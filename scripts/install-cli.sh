#!/bin/sh
# Save this installer from a trusted release; the PEM must be independently pinned.
set -eu
command -v python3 >/dev/null || { echo 'Installer requires Python 3.8+ and OpenSSL 3+' >&2; exit 1; }
exec python3 - "$@" <<'PY'
import argparse, base64, fcntl, hashlib, json, os, pathlib, platform, re, shutil, struct, subprocess, sys, tempfile, urllib.parse, urllib.request

def fail(message):
    raise RuntimeError(message)

def version(value):
    if not isinstance(value, str) or not re.fullmatch(r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)', value):
        fail('Invalid release version')
    return tuple(map(int, value.split('.')))

def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()

def cleanup_downloads():
    for work in root.glob('.skillhub-download-*'):
        if work.is_symlink() or not work.is_dir() or work.stat().st_uid != os.getuid() or work.stat().st_mode & 0o077:
            fail('Unowned installer staging directory; preserved')
        marker = work / '.installer-owner'
        if not any(work.iterdir()):
            work.rmdir()
        elif marker.is_symlink() or not marker.is_file() or marker.read_text() != 'skillhub-cli-download-v1\n':
            fail('Unowned installer staging directory; preserved')
        else:
            shutil.rmtree(work)

def safe_directory(path):
    # Reject aliases and shared/writable parent directories before any writes.
    if path != path.resolve():
        fail('Install paths must not traverse symlinks')
    for item in [path] + list(path.parents)[:-1]:
        if item.exists():
            stat = item.stat()
            if not item.is_dir() or (stat.st_uid not in (0, os.getuid())) or stat.st_mode & 0o022:
                fail('Unsafe install directory: ' + str(item))

def atomic_link(path, target):
    temporary = path.with_name(path.name + '.new')
    if temporary.exists() or temporary.is_symlink():
        fail('Unexpected pending link: ' + str(temporary))
    temporary.symlink_to(target)
    os.replace(temporary, path)

def fetch(url, target, limit):
    parsed = urllib.parse.urlsplit(url)
    if parsed.username or parsed.password or parsed.fragment:
        fail('Invalid release URL')
    # HTTP only on explicit loopback for offline integration fixtures.
    if parsed.scheme != 'https' and not (args.allow_local_source and (parsed.scheme == 'file' or parsed.scheme == 'http' and parsed.hostname in ('localhost', '127.0.0.1', '::1'))):
        fail('Release downloads require HTTPS')
    class Redirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if urllib.parse.urlsplit(newurl).scheme != 'https':
                fail('Insecure release redirect')
            return super().redirect_request(req, fp, code, msg, headers, newurl)
    opener = urllib.request.build_opener(Redirect)
    with opener.open(url, timeout=20) as response, target.open('xb') as output:
        expected = response.headers.get('Content-Length')
        total = 0
        while True:
            block = response.read(min(1024 * 1024, limit - total + 1))
            if not block:
                break
            total += len(block)
            if total > limit:
                fail('Download exceeds expected size')
            output.write(block)
        if expected is not None and total != int(expected):
            fail('Interrupted download')

def verify(path, signature, work):
    raw = base64.b64decode(signature.strip(), validate=True)
    if len(raw) != 64:
        fail('Invalid Ed25519 signature length')
    sig = work / 'verify.sig'
    sig.write_bytes(raw)
    result = subprocess.run(['openssl', 'pkeyutl', '-verify', '-pubin', '-inkey', str(key), '-rawin', '-in', str(path), '-sigfile', str(sig)], capture_output=True)
    if result.returncode:
        fail('Ed25519 signature rejected (OpenSSL 3+ required)')

def smoke(path, expected, work):
    header = path.read_bytes()[:64]
    machine = 62 if architecture == 'x86_64' else 183
    if len(header) < 64 or header[:6] != b'\x7fELF\x02\x01' or struct.unpack('<H', header[18:20])[0] != machine:
        fail('ELF architecture mismatch')
    path.chmod(0o755)
    home = work / 'smoke-home'
    home.mkdir(exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k not in ('DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DBUS_SYSTEM_BUS_ADDRESS') and not k.startswith(('SKILLHUB_', 'XDG_'))}
    env.update(HOME=str(home), XDG_CONFIG_HOME=str(home / '.config'), XDG_DATA_HOME=str(home / '.local/share'))
    result = subprocess.run([str(path), '--version'], env=env, capture_output=True, text=True, timeout=30)
    if result.returncode or result.stdout.strip() != 'skillhub ' + expected:
        fail('Executable version smoke rejected')

def receipt(name):
    if not isinstance(name, str) or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{16}', name):
        fail('Invalid managed release name')
    if (root / 'versions').is_symlink():
        fail('Replaced versions directory')
    directory = root / 'versions' / name
    if directory.is_symlink() or not directory.is_dir():
        fail('Managed release directory missing or replaced')
    for child in directory.iterdir():
        if child.name not in ('skillhub', 'receipt.json', 'THIRD_PARTY_NOTICES.txt') or child.is_symlink() or not child.is_file():
            fail('Unowned content in managed release')
    data = json.loads((directory / 'receipt.json').read_text())
    if data.get('owner') != 'skillhub-cli-v1' or data.get('name') != name or digest(directory / 'skillhub') != data.get('sha256') or digest(directory / 'THIRD_PARTY_NOTICES.txt') != data.get('noticesSha256'):
        fail('Managed release modified; preserve and inspect manually')
    version(data['version'])
    return data

def read_state():
    if not state_path.exists():
        if any(p.name != '.lock' for p in root.iterdir()):
            fail('Refusing unowned installation directory')
        return None
    if state_path.is_symlink():
        fail('Replaced install metadata')
    state = json.loads(state_path.read_text())
    if state.get('owner') != 'skillhub-cli-v1' or state.get('binDir') != str(bin_dir):
        fail('Install ownership mismatch')
    version(state['highWater'])
    names = state.get('releases')
    if not isinstance(names, list) or not names or len(set(names)) != len(names):
        fail('Invalid managed release list')
    for name in names:
        receipt(name)
    for label in ('current', 'previous'):
        name = state.get(label)
        link = root / label
        if name is None:
            if link.exists() or link.is_symlink():
                fail('Unowned release pointer')
        elif name not in names or not link.is_symlink() or os.readlink(link) != 'versions/' + name:
            fail('Managed release pointer changed')
    if not shim.is_symlink() or os.readlink(shim) != str(root / 'current/skillhub'):
        fail('Refusing replaced shim')
    return state

def save_state(state):
    pending = root / 'state.new'
    with pending.open('x') as stream:
        json.dump(state, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(pending, state_path)

def recover():
    journal = root / 'transaction.json'
    if not journal.exists():
        return
    if journal.is_symlink():
        fail('Replaced transaction journal')
    transaction = json.loads(journal.read_text())
    old, new = transaction['old'], transaction['new']
    for state in (old, new):
        if state and (state.get('owner') != 'skillhub-cli-v1' or state.get('binDir') != str(bin_dir)):
            fail('Untrusted transaction journal')
    committed = state_path.exists() and json.loads(state_path.read_text()) == new
    selected = new if committed else old
    pending_shim = shim.with_name(shim.name + '.new')
    if pending_shim.is_symlink() and os.readlink(pending_shim) == str(root / 'current/skillhub'):
        pending_shim.unlink()
    elif pending_shim.exists() or pending_shim.is_symlink():
        fail('Replaced pending shim')
    for label in ('current', 'previous'):
        link = root / label
        if link.exists() and not link.is_symlink():
            fail('Replaced transaction pointer')
        pending = root / (label + '.new')
        if pending.is_symlink():
            pending.unlink()
        if selected and selected.get(label):
            receipt(selected[label])
            atomic_link(link, 'versions/' + selected[label])
        elif link.is_symlink():
            link.unlink()
    if selected:
        if shim.is_symlink() and os.readlink(shim) != str(root / 'current/skillhub'):
            fail('Replaced transaction shim')
    elif shim.is_symlink() and os.readlink(shim) == str(root / 'current/skillhub'):
        shim.unlink()
    if not committed:
        for name in new['releases']:
            if old and name in old['releases']:
                continue
            directory = root / 'versions' / name
            if directory.exists():
                receipt(name)
                (directory / 'skillhub').unlink()
                (directory / 'receipt.json').unlink()
                (directory / 'THIRD_PARTY_NOTICES.txt').unlink()
                directory.rmdir()
        if not old and (root / 'versions').exists():
            (root / 'versions').rmdir()
    if (root / 'state.new').exists():
        (root / 'state.new').unlink()
    journal.unlink()

parser = argparse.ArgumentParser(description='Install/upgrade the signed GNU Linux CLI. Trust PEM and key version independently; never download them with the manifest.')
parser.add_argument('--manifest')
parser.add_argument('--public-key', help='Independently trusted Ed25519 PEM file')
parser.add_argument('--public-key-version')
parser.add_argument('--channel', choices=('stable', 'preview'), default='stable')
parser.add_argument('--install-dir', default=str(pathlib.Path.home() / '.local/share/skillhub-cli'))
parser.add_argument('--bin-dir', default=str(pathlib.Path.home() / '.local/bin'))
parser.add_argument('--allow-downgrade', action='store_true')
parser.add_argument('--allow-local-source', action='store_true', help='Permit file/loopback HTTP release sources for tests')
action = parser.add_mutually_exclusive_group()
action.add_argument('--upgrade', action='store_true', help='Upgrade an existing managed installation')
action.add_argument('--uninstall', action='store_true')
action.add_argument('--rollback', action='store_true')
parser.add_argument('--purge-data', action='store_true')
parser.add_argument('--confirm-purge-data', action='store_true')
args = parser.parse_args()
try:
    os.umask(0o077)
    if platform.system() != 'Linux':
        fail('This installer supports GNU Linux only')
    architecture = platform.machine()
    if architecture not in ('x86_64', 'aarch64'):
        fail('Unsupported CPU architecture')
    glibc = os.confstr('CS_GNU_LIBC_VERSION').split()[-1]
    if not re.fullmatch(r'\d+\.\d+', glibc):
        fail('GNU glibc required')
    if (args.purge_data or args.confirm_purge_data) and not (args.uninstall and args.purge_data and args.confirm_purge_data):
        fail('Data purge requires --uninstall --purge-data --confirm-purge-data')
    root = pathlib.Path(os.path.abspath(os.path.expanduser(args.install_dir)))
    bin_dir = pathlib.Path(os.path.abspath(os.path.expanduser(args.bin_dir)))
    data_dir = pathlib.Path.home() / '.skillhub'
    if any(path == data_dir or data_dir in path.parents or path in data_dir.parents for path in (root, bin_dir)) or root == bin_dir or root in bin_dir.parents or bin_dir in root.parents:
        fail('Install, bin and user data paths must be separate')
    safe_directory(root)
    safe_directory(bin_dir)
    if not root.exists() and (args.uninstall or args.rollback):
        fail('No managed CLI installation')
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        fail('Installation root must be private and owned by this user')
    lock_fd = os.open(root / '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        shim = bin_dir / 'skillhub'
        state_path = root / 'state.json'
        cleanup_downloads()
        recover()
        state = read_state()
        if args.upgrade and not state:
            fail('No managed CLI installation to upgrade')
        allowed = {'.lock', 'state.json', 'current', 'previous', 'versions'}
        if any(p.name not in allowed for p in root.iterdir()):
            fail('Unowned install content; manual inspection required')
        if args.uninstall:
            if not state:
                fail('No managed CLI installation')
            # Preflight all ownership before removing anything. No recursive install deletion.
            if set(p.name for p in (root / 'versions').iterdir()) != set(state['releases']):
                fail('Unowned install content; manual inspection required')
            if args.purge_data and data_dir.is_symlink():
                fail('Refusing symlinked user data purge')
            shim.unlink()
            for label in ('current', 'previous'):
                if (root / label).is_symlink():
                    (root / label).unlink()
            for name in state['releases']:
                directory = root / 'versions' / name
                (directory / 'skillhub').unlink()
                (directory / 'receipt.json').unlink()
                (directory / 'THIRD_PARTY_NOTICES.txt').unlink()
                directory.rmdir()
            (root / 'versions').rmdir()
            state_path.unlink()
            if args.purge_data and data_dir.exists():
                shutil.rmtree(data_dir)
            print('CLI uninstalled; user data ' + ('purged' if args.purge_data else 'preserved'))
        else:
            if args.rollback and (not state or not state.get('previous')):
                fail('No previous release to roll back to')
            if state is None and (shim.exists() or shim.is_symlink()):
                fail('Refusing to replace an existing skillhub command')
            with tempfile.TemporaryDirectory(prefix='.skillhub-download-', dir=root) as temporary:
                work = pathlib.Path(temporary)
                (work / '.installer-owner').write_text('skillhub-cli-download-v1\n')
                staged = None
                if args.rollback:
                    name = state['previous']
                    smoke(root / 'versions' / name / 'skillhub', receipt(name)['version'], work)
                else:
                    if not args.manifest or not args.public_key or not args.public_key_version:
                        fail('--manifest, --public-key and --public-key-version are required')
                    key = pathlib.Path(args.public_key).resolve(strict=True)
                    public_der = subprocess.run(['openssl', 'pkey', '-pubin', '-in', str(key), '-outform', 'DER'], capture_output=True, check=True).stdout
                    if len(public_der) != 44 or public_der[:12] != bytes.fromhex('302a300506032b6570032100'):
                        fail('Trusted key must be Ed25519')
                    manifest = work / 'manifest.json'
                    detached = work / 'manifest.sig'
                    fetch(args.manifest, manifest, 1024 * 1024)
                    fetch(args.manifest + '.sig', detached, 1024)
                    verify(manifest, detached.read_text(), work)
                    m = json.loads(manifest.read_text())
                    target = 'linux-' + architecture
                    if type(m.get('schemaVersion')) is not int or m['schemaVersion'] != 1 or m.get('channel') != args.channel or m.get('publicKeyVersion') != args.public_key_version:
                        fail('Manifest schema, channel or trusted key version mismatch')
                    if not isinstance(m.get('publishedAt'), str) or not m['publishedAt'].strip():
                        fail('Missing manifest publication timestamp')
                    incoming = version(m['version'])
                    if not re.fullmatch(r'\d+\.\d+', m['minGlibc']) or tuple(map(int, glibc.split('.'))) < tuple(map(int, m['minGlibc'].split('.'))):
                        fail('Host glibc is below release minimum')
                    if state and incoming < version(state['highWater']) and not args.allow_downgrade:
                        fail('Downgrade rejected; use --allow-downgrade explicitly')
                    if set(m['artifacts']) != {'linux-x86_64', 'linux-aarch64'}:
                        fail('Manifest architecture set mismatch')
                    a = m['artifacts'][target]
                    if type(a['size']) is not int or not 0 < a['size'] <= 512 * 1024 * 1024 or not re.fullmatch(r'[a-f0-9]{64}', a['sha256']) or not re.fullmatch(r'[A-Za-z0-9._-]+', a['filename']) or target not in a['filename'] or urllib.parse.urlsplit(a['url']).path.split('/')[-1] != a['filename']:
                        fail('Invalid artifact metadata or architecture')
                    binary = work / 'skillhub'
                    fetch(a['url'], binary, a['size'])
                    if binary.stat().st_size != a['size'] or digest(binary) != a['sha256']:
                        fail('Artifact size or SHA-256 mismatch')
                    verify(binary, a['signature'], work)
                    n = a['notices']
                    if type(n['size']) is not int or not 0 < n['size'] <= 8 * 1024 * 1024 or not re.fullmatch(r'[a-f0-9]{64}', n['sha256']):
                        fail('Invalid signed license notices metadata')
                    notices = work / 'THIRD_PARTY_NOTICES.txt'
                    fetch(n['url'], notices, n['size'])
                    if notices.stat().st_size != n['size'] or digest(notices) != n['sha256']:
                        fail('License notices size or SHA-256 mismatch')
                    smoke(binary, m['version'], work)
                    name = m['version'] + '-' + a['sha256'][:16]
                    if state:
                        for existing in state['releases']:
                            r = receipt(existing)
                            if r['version'] == m['version'] and r['sha256'] != a['sha256']:
                                fail('Immutable release version was replaced')
                    versions = root / 'versions'
                    if versions.is_symlink():
                        fail('Replaced versions directory')
                    destination = versions / name
                    if destination.exists():
                        if not state or name not in state['releases']:
                            fail('Unowned release directory')
                    else:
                        staged = work / 'release'
                        staged.mkdir()
                        os.replace(binary, staged / 'skillhub')
                        os.replace(notices, staged / 'THIRD_PARTY_NOTICES.txt')
                        (staged / 'receipt.json').write_text(json.dumps({'owner': 'skillhub-cli-v1', 'name': name, 'version': m['version'], 'sha256': a['sha256'], 'noticesSha256': n['sha256']}))
                bin_dir.mkdir(parents=True, exist_ok=True)
                if state is None and (shim.exists() or shim.is_symlink()):
                    fail('Refusing to replace an existing skillhub command')
                old = dict(state) if state else None
                new = dict(state) if state else {'owner': 'skillhub-cli-v1', 'binDir': str(bin_dir), 'releases': [], 'highWater': m['version'], 'current': None, 'previous': None}
                if name not in new['releases']:
                    new['releases'] = new['releases'] + [name]
                if name != new['current']:
                    new['previous'], new['current'] = new['current'], name
                if not args.rollback and version(m['version']) > version(new['highWater']):
                    new['highWater'] = m['version']
                # A failed switch restores the previous pointer and receipt. Downloads never touch it.
                try:
                    journal = root / 'transaction.json'
                    with journal.open('x') as stream:
                        json.dump({'old': old, 'new': new}, stream)
                        stream.flush()
                        os.fsync(stream.fileno())
                    (root / 'versions').mkdir(exist_ok=True)
                    if staged:
                        os.replace(staged, root / 'versions' / name)
                    if new['previous']:
                        atomic_link(root / 'previous', 'versions/' + new['previous'])
                    atomic_link(root / 'current', 'versions/' + name)
                    if state is None:
                        atomic_link(shim, str(root / 'current/skillhub'))
                    smoke(shim, receipt(name)['version'], work)
                    save_state(new)
                    journal.unlink()
                except BaseException:
                    recover()
                    raise
                print('CLI ready: ' + str(shim) + ' (' + receipt(name)['version'] + '); add bin directory to PATH if needed')
except (Exception, KeyboardInterrupt) as error:
    print('skillhub installer: ' + str(error), file=sys.stderr)
    sys.exit(1)
PY
