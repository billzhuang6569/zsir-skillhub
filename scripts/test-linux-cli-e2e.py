#!/usr/bin/env python3
"""Disposable-container capstone. No production requests, signing keys, or user HOME.

Run a GNU Linux candidate mounted at /candidate/skillhub, with this repository at
/src, in a fresh python:3.12-bookworm container. Set SKILLHUB_E2E_CONTAINER=1 and
add loopback hosts for bill-api.whatonearth.work, account.whatonearth.work and
private.example.test. Root is used only to bind TLS/install an ephemeral CA and
create an ordinary UID 1000; every CLI/installer command runs after dropping UID.
The pseudo-TTY is a test harness for fake credentials, never real user consent.
"""
import base64
import hashlib
import http.server
import io
import ipaddress
import json
import os
import pathlib
import pty
import re
import select
import shutil
import socket
import ssl
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import uuid
import zipfile

ROOT = pathlib.Path('/home/skillhub-e2e')
OFFICIAL = 'https://bill-api.whatonearth.work/skillhub'
PRIVATE = 'https://private.example.test/instance'
PORTAL = 'https://account.whatonearth.work/realms/yitan'
USER = '73000000-0000-4000-8000-000000000001'
OTHER_USER = '73000000-0000-4000-8000-000000000002'
SKILL = '73000000-0000-4000-8000-000000000003'
ENTRY = '73000000-0000-4000-8000-000000000004'
TEAM = '73000000-0000-4000-8000-000000000005'
VERSION = '73000000-0000-4000-8000-000000000006'
OLD_VERSION = '73000000-0000-4000-8000-000000000007'
INSTANCE = '73000000-0000-4000-8000-000000000008'
SUBMISSION = '73000000-0000-4000-8000-000000000009'
CATALOG_SKILL = '73000000-0000-4000-8000-00000000000a'
PROPOSAL = '73000000-0000-4000-8000-00000000000b'
BUSINESS = 'fake-capstone-business-bearer'
SELFHOST = 'fake-capstone-private-instance-bearer'
CATALOG = 'fake-capstone-catalog-bearer'
VALUE = 'fake-capstone-runtime-value-730'
SECRETS = [BUSINESS, SELFHOST, CATALOG, VALUE, 'fake-portal-access', 'fake-portal-id', 'fake-private-device-code', 'fake-password', 'fake-other-device']
DOC = '---\nname: capstone-demo\ndescription: Capstone fixture\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n        required: true\n---\n# Capstone\n'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def package(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in sorted(files.items()):
            entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type=zipfile.ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content)
    return output.getvalue()


def card(data):
    digest = hashlib.sha256(b'skillhub-content-v1\n')
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for name in sorted(archive.namelist()):
            content = archive.read(name)
            digest.update(f'{name}\n{len(content)}\n'.encode())
            digest.update(content)
            digest.update(b'\n')
    return {'sha256': sha(data), 'size': len(data), 'contentHash': digest.hexdigest(), 'executablePaths': []}


class State:
    def __init__(self):
        data = package({'SKILL.md': DOC.encode()})
        self.cards = {sha(data): data}
        self.initial = card(data)
        self.entry = {'id': ENTRY, 'name': 'capstone-demo', 'revision': 1, 'deletedAt': None,
                      'sourceKind': 'local', 'authorSkillId': SKILL,
                      'profile': {'displayName': 'Capstone demo', 'description': 'Capstone fixture', 'labels': [],
                                  'triggerScenarios': [], 'compatibleAgents': ['claude'], 'envDependencies': []},
                      'card': self.initial}
        self.versions = [{'id': VERSION, 'version': '0.1.0', 'packageSha256': self.initial['sha256'], 'packageSize': len(data)}]
        self.receipts=[{'receiptId':str(uuid.uuid4()),'label':'0.1.0','cardSha256':self.initial['sha256'],'formalVersionId':VERSION,'formalLabel':'0.1.0'}]
        self.entry.update(versionPolicy=1,versionHighWater=10,versionMappingDigest=sha(json.dumps(self.receipts).encode()),version=self.receipts[0].copy())
        self.pointer = OLD_VERSION
        self.pushes = 0
        self.proposal={'id':PROPOSAL,'skillId':SKILL,'teamId':TEAM,'status':'open','mergedVersionId':None}
        self.submissions = {}
        self.catalog_ops = {}
        self.catalog_user = USER
        self.requests = []
        self.drop_push = False
        self.drop_submit = False
        self.revoked = False
        self.old = False
        self.catalog_old = False
        self.other_device_valid = True
        self.failures = []


STATE = State()


class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def response(self, status, value=None, raw=None, headers=None):
        data = raw if raw is not None else json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        for key, val in (headers or {}).items():
            self.send_header(key, val)
        self.end_headers()
        self.wfile.write(data)

    def handle_request(self):
        try:
            self.route()
        except Exception as error:
            STATE.failures.append(type(error).__name__ + ': ' + str(error))
            self.response(500, {'error': 'mock assertion failed'})

    def route(self):
        authority = self.headers.get('Host', '').split(':')[0]
        private = authority == 'private.example.test'
        data = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        bearer = self.headers.get('Authorization', '')
        if authority == 'bill-api.whatonearth.work':
            assert SELFHOST not in bearer
            assert SELFHOST.encode() not in data
        STATE.requests.append((self.command, authority, self.path, 'catalog' if CATALOG in bearer else 'private' if SELFHOST in bearer else 'product' if BUSINESS in bearer else 'anonymous'))
        path = self.path.split('?', 1)[0]
        if authority == 'account.whatonearth.work':
            assert not bearer
            if path.endswith('/.well-known/openid-configuration'):
                return self.response(200, {'issuer': PORTAL, 'device_authorization_endpoint': PORTAL + '/protocol/openid-connect/auth/device'})
            if path.endswith('/auth/device'):
                return self.response(200, {'device_code': 'fake-private-device-code', 'user_code': 'TEST-0730', 'verification_uri': PORTAL + '/device', 'expires_in': 120, 'interval': 1})
            if path.endswith('/token'):
                return self.response(200, {'access_token': 'fake-portal-access', 'id_token': 'fake-portal-id'})
            return self.response(404, {})
        prefix = '/instance' if private else '/skillhub'
        path = path.removeprefix(prefix)
        body = json.loads(data) if data and self.headers.get('Content-Type', '').startswith('application/json') else {}
        user = {'id': USER, 'email': 'capstone@example.test', 'displayName': 'Capstone', 'avatarUrl': None, 'marketplaceRole': 'user'}
        if path == '/health':
            return self.response(200, {'profile': 'selfhost' if private else 'yitan-official', 'status': 'ok', 'version': '0.36.0',
                                      'auth': {'password': private, 'yitanOidc': not private, 'registration': 'closed'},
                                      'features': {'marketplace': not private, 'ai': False, 'avatars': False}, 'media': {'allowedImageHosts': []},
                                      'instance': {'id': INSTANCE, 'publicKey': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'},
                                      'capabilities': [] if STATE.old else ['skills.library-sync.v1', 'skills.version-policy.v1', 'skills.packages.v1']})
        if path == '/api/setup/status':
            return self.response(200, {'initialized': True})
        if path == '/api/auth/yitan/exchange':
            assert not bearer
            if body.get('purpose') == 'catalog':
                return self.response(200, {'token': CATALOG, 'expiresAt': '2099-01-01T00:00:00.000Z', 'user': {'id': STATE.catalog_user, 'displayName': 'Catalog', 'avatarUrl': None}})
            assert body.get('grantType') == 'device_code'
            return self.response(200, {'token': BUSINESS, 'tokenType': 'Bearer', 'expiresIn': 3600, 'user': user})
        if path == '/api/auth/login':
            assert private and body.get('password') == 'fake-password'
            return self.response(200, {'token': SELFHOST, 'tokenType': 'Bearer', 'expiresIn': 3600, 'user': user})
        if path == '/api/auth/me':
            assert bearer == 'Bearer ' + (SELFHOST if private else BUSINESS) or (bearer=='Bearer fake-other-device' and STATE.other_device_valid)
            return self.response(200, {'user': user})
        if path == '/api/auth/catalog/logout':
            assert bearer == 'Bearer ' + CATALOG
            return self.response(200, {})
        if path in ('/api/auth/logout', '/api/auth/logout-all'):
            raise AssertionError('local logout must not revoke other devices')
        if path == '/api/library':
            if self.command == 'GET':
                return self.response(200, {'entries': [STATE.entry]})
        if path.startswith('/api/cards/'):
            digest = path.split('/')[3]
            if path.endswith('/meta'):
                return self.response(200, card(STATE.cards[digest]))
            return self.response(200, raw=STATE.cards[digest], headers={'X-Checksum-Sha256': digest})
        if path == '/api/cards' and self.command == 'POST':
            content = base64.b64decode(body['packageBase64'])
            assert sha(content) == body['packageSha256']
            STATE.cards[sha(content)] = content
            return self.response(200, card(content))
        if path == f'/api/library/{ENTRY}' and self.command == 'PUT':
            assert body['baseRevision'] == STATE.entry['revision']
            if 'source' in body:
                digest = body['source']['cardSha256']
                STATE.entry['card'] = card(STATE.cards[digest])
                STATE.entry['version']=None
            if 'profile' in body:
                STATE.entry['profile'] = body['profile']
            STATE.entry['revision'] += 1
            intent=body.get('versionIntent')
            if intent:
                if intent['kind']=='formal':
                    formal=next(v for v in STATE.versions if v['id']==intent['versionId'])
                    assert formal['packageSha256']==STATE.entry['card']['sha256']
                    label=formal['version']
                    receipt=next((r for r in STATE.receipts if r['label']==label and r['cardSha256']==formal['packageSha256']),None)
                    if receipt is None:
                        receipt={'receiptId':str(uuid.uuid4()),'label':label,'cardSha256':formal['packageSha256']}
                        STATE.receipts.append(receipt)
                    receipt.update(formalVersionId=formal['id'],formalLabel=label)
                else:
                    assert intent['kind']=='save'
                    label=intent['label']
                    receipt={'receiptId':str(uuid.uuid4()),'label':label,'cardSha256':STATE.entry['card']['sha256'],'formalVersionId':None,'formalLabel':None}
                    STATE.receipts.append(receipt)
                STATE.entry['versionHighWater']=max(STATE.entry['versionHighWater'],int(label.replace('.','')))
                STATE.entry['versionMappingDigest']=sha(json.dumps(STATE.receipts).encode())
                STATE.entry['version']=receipt.copy()
                STATE.entry['acceptedVersionReceipt']=receipt.copy()
            return self.response(200, STATE.entry)
        if path == f'/api/library/{ENTRY}/receipts':
            return self.response(200, {'entryId': ENTRY, 'entryRevision': STATE.entry['revision'], 'versionPolicy': 1, 'versionHighWater': STATE.entry['versionHighWater'], 'versionMappingDigest': STATE.entry['versionMappingDigest'], 'receipts': STATE.receipts})
        if path == f'/api/library/{ENTRY}/author-asset':
            return self.response(200, {'skill': {'id': SKILL, 'name': 'capstone-demo', 'currentVersion': STATE.versions[-1]['version']}, 'entry': STATE.entry})
        detail = {'id': SKILL, 'name': 'capstone-demo', 'displayName': 'Capstone demo', 'authorId': USER,
                  'currentVersion': STATE.versions[-1]['version'], 'versions': STATE.versions,
                  'teamShares': [] if STATE.revoked else [{'teamId': TEAM}]}
        if path == '/api/skills':
            return self.response(200, [detail])
        if path == f'/api/skills/{SKILL}':
            return self.response(200, detail)
        if path == f'/api/skills/{SKILL}/versions':
            if self.command == 'POST':
                content = base64.b64decode(body['packageBase64'])
                assert sha(content) == body['packageSha256']
                version = next((v for v in STATE.versions if v['version'] == body['version']), None)
                if version:
                    assert version['packageSha256'] == body['packageSha256']
                else:
                    version = {'id': str(uuid.uuid4()), 'version': body['version'], 'packageSha256': sha(content), 'packageSize': len(content)}
                    STATE.versions.append(version)
                    STATE.cards[sha(content)] = content
                return self.response(200, version)
            return self.response(200, STATE.versions)
        if path == f'/api/skills/{SKILL}/shares/{TEAM}':
            if STATE.revoked or STATE.old:
                return self.response(404, {'error': 'share missing'})
            if self.command == 'PUT':
                assert body['expectedVersionId'] == STATE.pointer
                assert body['versionId'] in [v['id'] for v in STATE.versions]
                STATE.pointer = body['versionId']
                assert body['mergedProposalIds']==[PROPOSAL]
                assert STATE.proposal['status']=='open'
                STATE.proposal.update(status='merged',mergedVersionId=body['versionId'])
                STATE.pushes += 1
                if STATE.drop_push:
                    STATE.drop_push = False
                    self.close_connection = True
                    return
            version = next((v for v in STATE.versions if v['id'] == STATE.pointer), STATE.versions[0])
            return self.response(200, {'versionId': STATE.pointer, 'version': version['version'], 'packageSha256': version['packageSha256'], 'recipientCount': 1})
        if path == f'/api/skills/{SKILL}/proposals':
            return self.response(200,[STATE.proposal])
        if path.startswith('/api/marketplace/'):
            assert bearer == 'Bearer ' + CATALOG
            if STATE.catalog_old:
                return self.response(404, {'error':'old Catalog server'})
            if path == '/api/marketplace/mine':
                items = [{'skillId': s['skillId'], 'listing': None, 'latestSubmission': s} for s in STATE.submissions.values()]
                return self.response(200, {'items': items})
            if path.startswith('/api/marketplace/mine/'):
                return self.response(200, STATE.submissions[path.rsplit('/', 1)[1]])
            if path.endswith('/withdraw'):
                submission = STATE.submissions[path.split('/')[-2]]
                submission['status'] = 'withdrawn'
                return self.response(200, submission)
            if self.command == 'DELETE':
                return self.response(204, raw=b'')
            if path == '/api/marketplace/catalog-submissions':
                operation = body['clientOperationId']
                if operation in STATE.catalog_ops:
                    return self.response(200, STATE.catalog_ops[operation])
                content = base64.b64decode(body['packageBase64'])
                assert sha(content) == body['packageSha256']
                assert body['sourceOrigin'].rstrip('/') == PRIVATE
                assert SELFHOST.encode() not in content
                version = {'id': str(uuid.uuid4()), 'version': body['version'], 'packageSha256': body['packageSha256']}
                submission = {'id': str(uuid.uuid4()), 'skillId': CATALOG_SKILL, 'version': version, 'status': 'submitted'}
                STATE.submissions[submission['id']] = submission
                STATE.catalog_ops[operation] = submission
                if STATE.drop_submit:
                    STATE.drop_submit = False
                    self.close_connection = True
                    return
                return self.response(200, submission)
            if path == f'/api/marketplace/skills/{SKILL}/submissions':
                version = next(v for v in STATE.versions if v['id'] == body['versionId'])
                submission = {'id': SUBMISSION, 'skillId': SKILL, 'version': version, 'status': 'submitted'}
                STATE.submissions[SUBMISSION] = submission
                return self.response(200, submission)
        self.response(404, {'error': 'fixture route unavailable'})

    do_GET = handle_request
    do_POST = handle_request
    do_PUT = handle_request
    do_DELETE = handle_request


def setup():
    assert os.environ.get('SKILLHUB_E2E_CONTAINER') == '1' and pathlib.Path('/.dockerenv').exists(), 'requires an explicitly disposable container'
    assert os.getuid() == 0, 'root only for disposable-container CA/port preparation'
    for origin in [OFFICIAL,PRIVATE,PORTAL]:
        host=urllib.parse.urlsplit(origin).hostname
        addresses=socket.getaddrinfo(host,None)
        assert addresses and all(ipaddress.ip_address(a[4][0]).is_loopback for a in addresses), 'all compiled service hosts must resolve only to container loopback'
    ROOT.mkdir(mode=0o700)
    os.chown(ROOT, 1000, 1000)
    cert = pathlib.Path('/tmp/capstone-tls.crt')
    key = pathlib.Path('/tmp/capstone-tls.key')
    ca=pathlib.Path('/tmp/capstone-ca.crt')
    ca_key=pathlib.Path('/tmp/capstone-ca.key')
    csr=pathlib.Path('/tmp/capstone-leaf.csr')
    extensions=pathlib.Path('/tmp/capstone-leaf.ext')
    extensions.write_text('subjectAltName=DNS:bill-api.whatonearth.work,DNS:account.whatonearth.work,DNS:private.example.test\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n')
    subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',str(ca_key),'-out',str(ca),'-days','1','-subj','/CN=capstone-local-test-CA','-addext','basicConstraints=critical,CA:TRUE'],check=True,capture_output=True)
    subprocess.run(['openssl','req','-newkey','rsa:2048','-nodes','-keyout',str(key),'-out',str(csr),'-subj','/CN=bill-api.whatonearth.work'],check=True,capture_output=True)
    subprocess.run(['openssl','x509','-req','-in',str(csr),'-CA',str(ca),'-CAkey',str(ca_key),'-CAcreateserial','-out',str(cert),'-days','1','-extfile',str(extensions)],check=True,capture_output=True)
    shutil.copy(ca, '/usr/local/share/ca-certificates/skillhub-capstone.crt')
    subprocess.run(['update-ca-certificates'], check=True, capture_output=True)
    server = http.server.ThreadingHTTPServer(('0.0.0.0', 443), Mock)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    os.setgroups([])
    os.setgid(1000)
    os.setuid(1000)
    assert os.getuid() != 0
    return server


ENV = {}


def safe(text):
    for secret in SECRETS:
        assert secret not in text, 'plaintext fixture credential leaked to CLI output'
    return text


def command(args, expected=0, stdin=None, tty=False, raw=False):
    executable = str(ROOT / '.local/bin/skillhub')
    call = args if raw else [executable] + args
    if tty:
        master, slave = pty.openpty()
        process = subprocess.Popen(call, env=ENV, stdin=slave, stderr=slave, stdout=subprocess.PIPE)
        os.close(slave)
        transcript = b''
        sent_value = False
        sent_challenge = False
        deadline = time.monotonic() + 90
        while process.poll() is None:
            assert time.monotonic() < deadline, 'TTY command timed out'
            ready, _, _ = select.select([master], [], [], 0.1)
            if ready:
                try:
                    transcript += os.read(master, 65536)
                except OSError:
                    break
                if stdin and not sent_value and '不显示'.encode() in transcript:
                    os.write(master, stdin.encode() + b'\n')
                    sent_value = True
                challenge = re.search('确认上述操作请输入 ([a-f0-9]{8})'.encode(), transcript)
                if challenge and not sent_challenge:
                    os.write(master, challenge.group(1) + b'\n')
                    sent_challenge = True
        output, _ = process.communicate(timeout=10)
        error = transcript.decode(errors='replace')
        os.close(master)
        code = process.returncode
    else:
        result = subprocess.run(call, env=ENV, input=stdin, text=True, capture_output=True, timeout=90)
        output = result.stdout.encode()
        error = result.stderr
        code = result.returncode
    output = safe(output.decode(errors='replace'))
    error = safe(error)
    # Device codes/authorization URLs remain only inside the test TTY.
    if tty:
        error = re.sub(r'TEST-0730|(?<=请输入 )[a-f0-9]{8}', '[TEST-REDACTED]', error)
    print('COMMAND', ' '.join(call), 'EXIT', code, flush=True)
    print(output.strip(), flush=True)
    if error.strip():
        print('STDERR', error.strip(), flush=True)
    assert code == expected, f'expected exit {expected}, observed {code}'
    assert not STATE.failures, STATE.failures
    return json.loads(output) if output.lstrip().startswith('{') else output + error


def operation(family, action, flags, drop=False):
    preflight = command([family, action, 'preflight'] + flags)
    digest = preflight['data']['planDigest']
    apply = [family, action, 'apply'] + flags + ['--plan-digest', digest]
    first = command(apply, expected=5 if drop else 0)
    if drop:
        assert first['error']['code'] == 'OPERATION_OUTCOME_UNKNOWN'
    recovered = command(apply)
    command([family, action, 'status'] + flags)
    return recovered['data']


def signed_source(binary):
    release = ROOT / 'release'
    release.mkdir()
    key = release / 'ephemeral-signing.pem'
    public = release / 'trusted.pem'
    subprocess.run(['openssl', 'genpkey', '-algorithm', 'ED25519', '-out', str(key)], check=True, capture_output=True)
    subprocess.run(['openssl', 'pkey', '-in', str(key), '-pubout', '-out', str(public)], check=True, capture_output=True)
    def sign(path):
        return base64.b64encode(subprocess.check_output(['openssl', 'pkeyutl', '-sign', '-inkey', str(key), '-rawin', '-in', str(path)])).decode()
    manifest = {'schemaVersion': 1, 'version': '0.36.0', 'channel': 'stable', 'publishedAt': '2026-12-11T00:00:00Z', 'minGlibc': '2.17', 'publicKeyVersion': 'capstone-test', 'artifacts': {}}
    for arch in ['x86_64', 'aarch64']:
        file = release / ('skillhub-linux-' + arch)
        machine=62 if arch=='x86_64' else 183
        payload=pathlib.Path(binary).read_bytes()
        if int.from_bytes(payload[18:20],'little')==machine:
            file.write_bytes(payload)
        else:
            # Only this host's real candidate is executed. The unused target is
            # a signed ELF-header fixture, never claimed as a second build.
            header=bytearray(64);header[:6]=b'\x7fELF\x02\x01';header[18:20]=machine.to_bytes(2,'little');file.write_bytes(header)
        notices = release / ('NOTICES-' + arch + '.txt')
        notices.write_text('Capstone local test fixture; not a published distribution.\n')
        manifest['artifacts']['linux-' + arch] = {'url': 'http://127.0.0.1:18080/' + file.name, 'filename': file.name, 'size': file.stat().st_size, 'sha256': sha(file.read_bytes()), 'signature': sign(file), 'notices': {'url': 'http://127.0.0.1:18080/' + notices.name, 'size': notices.stat().st_size, 'sha256': sha(notices.read_bytes())}}
    path = release / 'manifest.json'
    path.write_text(json.dumps(manifest))
    path.with_suffix('.json.sig').write_text(sign(path))
    key.unlink()
    class Release(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(release), **kwargs)
        def log_message(self, *_):
            pass
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 18080), Release)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return ['sh', '/src/scripts/install-cli.sh', '--manifest', 'http://127.0.0.1:18080/manifest.json', '--public-key', str(public), '--public-key-version', 'capstone-test', '--allow-local-source']


def main():
    global ENV
    setup()
    ENV = {'HOME': str(ROOT), 'USER': 'skillhub-e2e', 'LOGNAME': 'skillhub-e2e', 'PATH': str(ROOT / '.local/bin') + ':/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8'}
    for name in ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'DBUS_SYSTEM_BUS_ADDRESS']:
        assert name not in ENV
    print('ENVIRONMENT uid=1000 isolatedHome=true GUI=false DBus=false localMockOnly=true', flush=True)
    install = signed_source('/candidate/skillhub')
    command(install, raw=True)
    target = os.readlink(ROOT / '.local/bin/skillhub')
    # Simulated installed Agent executables are evidence, not just directories.
    for binary in ['claude', 'cursor-agent']:
        path = ROOT / '.local/bin' / binary
        path.write_text('#!/bin/sh\ncat "$HOME/.claude/skills/yitan-skillhub-manager/SKILL.md" >/dev/null\nexec skillhub status --json\n')
        path.chmod(0o755)
    command(['manager', 'install', '--agent', 'claude', '--agent', 'cursor', '--apply'])
    command(['manager', 'repair', '--apply'])
    assert os.readlink(ROOT / '.local/bin/skillhub') == target
    source = ROOT / '.skillhub/system-skills/yitan-skillhub-manager'
    files = list(source.rglob('*.md'))
    assert len(files) == 13
    assert '双模式' in (source / 'SKILL.md').read_text()
    for agent in ['.claude', '.cursor']:
        manager = ROOT / agent / 'skills/yitan-skillhub-manager'
        assert (manager / 'SKILL.md').read_text() == (source / 'SKILL.md').read_text()
        for file in files:
            assert (manager / file.relative_to(source)).read_bytes()==file.read_bytes()
    command(['claude'], raw=True)  # Simulated Agent consumes the new entry and calls public CLI.
    status = command(['status'])['data']
    assert status['distribution'] == 'standalone' and not status['desktopAvailable']
    assert {'auth', 'manager', 'sync', 'keys', 'team-push', 'marketplace-publish'} <= set(status['capabilities'])
    command(['server', 'show'])
    command(['auth', 'login', '--device'], tty=True)
    command(['auth', 'status', '--refresh'])
    command(['agent', 'policy', 'set', '--mode', 'default-agents', '--agent', 'claude'])
    command(['skill', 'cloud-list'])
    command(['skill', 'pull', '--entry-id', ENTRY])
    listing = command(['skill', 'list'])['data']
    assets = listing.get('skills', []) if isinstance(listing, dict) else listing
    local = next(s['id'] for s in assets if s.get('name') == 'capstone-demo')
    source_file = next(p for p in (ROOT / '.skillhub').rglob('SKILL.md') if p.parent.name == local and '/accounts/' in str(p) and '/skills/' in str(p))
    source_file.write_text(source_file.read_text() + '\nSynced from capstone CLI.\n')
    command(['sync'])
    cloud = STATE.cards[STATE.entry['card']['sha256']]
    with zipfile.ZipFile(io.BytesIO(cloud)) as archive:
        assert archive.read('SKILL.md') == source_file.read_bytes()
    print('REMOTE_READBACK exact edited SKILL.md matched', flush=True)
    # Save frozen local content before formal publication.
    command(['skill', 'snapshot', '--skill-id', local, '--message', 'capstone author release'])
    published = operation('skill', 'publish', ['--local-skill-id', local, '--client-operation-id', str(uuid.uuid4())])
    push_flags = ['--skill-id', published['serverSkillId'], '--team-id', TEAM, '--version-id', published['versionId'], '--package-sha256', published['packageSha256'], '--merged-proposal-id', PROPOSAL, '--client-operation-id', str(uuid.uuid4())]
    STATE.drop_push = True
    operation('team', 'push', push_flags)
    assert STATE.pushes == 1
    assert STATE.proposal['status']=='merged' and STATE.proposal['mergedVersionId']==published['versionId']
    STATE.revoked = True
    revoked = command(['team', 'push', 'preflight'] + push_flags[:-1] + [str(uuid.uuid4())], expected=4)
    assert revoked['error']['code'] == 'SERVER_UPGRADE_REQUIRED'
    STATE.revoked = False
    STATE.old = True
    command(['team', 'push', 'preflight'] + push_flags[:-1] + [str(uuid.uuid4())], expected=4)
    STATE.old = False
    # Human-only pseudo-TTY with fake data; output deliberately echoes both streams.
    saved = command(['env', 'set', local, '--key', 'API_KEY'], stdin=VALUE, tty=True)['data']
    key_id = saved['keyId']
    command(['env', 'sources', '--skill-id', local, '--key', 'API_KEY'])
    command(['env', 'consent', '--skill-id', local, '--key', 'API_KEY'])
    command(['env', 'select', '--skill-id', local, '--key', 'API_KEY', '--key-id', key_id], tty=True)
    probe=ROOT/'runtime-probe.py'
    probe.write_text('import os,sys\nv=os.environ["API_KEY"]\nprint("injected:"+v)\nprint(v,file=sys.stderr)\n')
    for permission in ['once', 'always']:
        command(['env', 'grant', '--skill-id', local, '--key', 'API_KEY', '--key-id', key_id, '--permission', permission], tty=True)
        runtime = str(ROOT / '.skillhub/runtime/bin/yitan-skillhub-runtime')
        output = command([runtime, 'run', local, '--', 'python3', str(probe)], raw=True)
        assert '[REDACTED]' in output
        if permission=='once':
            denied=command([runtime,'run',local,'--','python3',str(probe)],expected=1,raw=True)
            assert 'NEEDS_CONSENT' in denied
    command(['env', 'revoke', '--skill-id', local, '--key', 'API_KEY', '--key-id', key_id], tty=True)
    key_root=ROOT/'.skillhub/keys'
    key_files={p:sha(p.read_bytes()) for p in key_root.rglob('*') if p.is_file() and ('values' in p.parts or p.name=='data-key.bin')}
    assert len(key_files)>=2, 'expected the actual encrypted value blob and data key'
    command(['catalog', 'login', '--device'], tty=True)
    command(['catalog', 'status'])
    submit = ['--skill-id', SKILL, '--version-id', published['versionId'], '--client-operation-id', str(uuid.uuid4())]
    STATE.catalog_old=True
    obsolete=command(['marketplace','submit','preflight']+submit,expected=4)
    assert obsolete['error']['code']=='SERVER_UPGRADE_REQUIRED'
    STATE.catalog_old=False
    operation('marketplace', 'submit', submit)
    operation('marketplace', 'withdraw', ['--submission-id', SUBMISSION, '--client-operation-id', str(uuid.uuid4())])
    operation('marketplace', 'unpublish', ['--skill-id', SKILL, '--client-operation-id', str(uuid.uuid4())])
    # Separate private-space product login keeps the official Catalog identity.
    command(['server', 'use', PRIVATE])
    command(['auth', 'login', '--email', 'capstone@example.test', '--password-stdin'], stdin='fake-password\n')
    # A malicious private package cannot smuggle its bearer inside compressed text.
    bad=package({'SKILL.md':DOC.encode(),'notes.txt':(SELFHOST+'\n').encode()*100})
    assert SELFHOST.encode() not in bad, 'fixture must exercise decompressed credential scanning'
    bad_id=str(uuid.uuid4())
    STATE.cards[sha(bad)]=bad
    STATE.versions.append({'id':bad_id,'version':'0.1.8','packageSha256':sha(bad),'packageSize':len(bad)})
    blocked=command(['marketplace','submit','preflight','--skill-id',SKILL,'--version-id',bad_id,'--client-operation-id',str(uuid.uuid4())],expected=4)
    assert '凭据' in blocked['error']['message']
    STATE.versions.pop()
    STATE.drop_submit = True
    private_submit = ['--skill-id', SKILL, '--version-id', published['versionId'], '--client-operation-id', str(uuid.uuid4())]
    operation('marketplace', 'submit', private_submit, drop=True)
    assert len(STATE.catalog_ops) == 1
    # User B cannot replay user A's operation receipt.
    STATE.catalog_user = OTHER_USER
    command(['catalog', 'login', '--device'], tty=True)
    unknown = command(['marketplace', 'submit', 'status'] + private_submit, expected=5)
    assert unknown['error']['code'] == 'OPERATION_OUTCOME_UNKNOWN'
    command(['catalog', 'logout'])
    command(['auth', 'status', '--refresh'])
    command(['auth', 'logout'])
    assert STATE.other_device_valid
    other=urllib.request.Request(OFFICIAL+'/api/auth/me',headers={'Authorization':'Bearer fake-other-device'})
    with urllib.request.urlopen(other) as response:
        assert json.load(response)['user']['id']==USER
    auth = command(['auth', 'status'])
    assert auth['account']['state'] == 'guest'
    # The logged-out account projections are detached; system Manager survives.
    assert not (ROOT / '.claude/skills/capstone-demo').exists()
    assert (ROOT / '.claude/skills/yitan-skillhub-manager/SKILL.md').is_file()
    assert any((ROOT / '.skillhub').rglob('data-key.bin'))
    assert all(p.is_file() and sha(p.read_bytes())==digest for p,digest in key_files.items())
    assert source_file.is_file()
    command(install + ['--upgrade'], raw=True)
    assert os.readlink(ROOT / '.local/bin/skillhub') == target
    command(['sh', '/src/scripts/install-cli.sh', '--uninstall'], raw=True)
    assert not (ROOT / '.local/bin/skillhub').exists()
    assert source_file.is_file() and any((ROOT / '.skillhub').rglob('data-key.bin'))
    assert all(p.is_file() and sha(p.read_bytes())==digest for p,digest in key_files.items())
    assert not STATE.failures
    print('REQUEST_AUDIT', json.dumps(STATE.requests), flush=True)
    print('CAPSTONE_E2E_PASSED managerFiles=13 conflicts=0 teamPushes=1 privateTokenLeaks=0 userAssetsPreserved=true otherDeviceValid=true', flush=True)


if __name__ == '__main__':
    main()
