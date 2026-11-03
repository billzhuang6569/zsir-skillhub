//! Unit-test transport: fixture-root scoped, no socket and no production fallback.
use super::*;

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) enum Mode {
    Offline,
    NoCapability,
    Capable,
}
#[derive(Deserialize, Serialize)]
pub(crate) struct Scenario {
    pub mode: Mode,
    #[serde(default)]
    pub legacy: Vec<key_resolver::Candidate>,
    #[serde(default)]
    pub values: BTreeMap<String, String>,
}
impl Scenario {
    pub(crate) fn new(mode: Mode) -> Self {
        Self {
            mode,
            legacy: vec![],
            values: BTreeMap::new(),
        }
    }
    pub(crate) fn install(&self, home: &Path) {
        runtime_env::write_private_json(&home.join("runtime/key-server-fixture.json"), self)
            .unwrap();
    }
    pub(crate) fn load(home: &Path) -> Result<Option<Self>, String> {
        let path = home.join("runtime/key-server-fixture.json");
        if !path.try_exists().map_err(|_| "测试服务配置不可读")? {
            return Ok(None);
        }
        runtime_env::read_private_json(&path).map(Some)
    }
    pub(crate) fn calls(home: &Path) -> Vec<String> {
        fs::read_to_string(home.join("runtime/key-server-calls.txt"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }
    pub(crate) fn record(&self, home: &Path, route: &str) -> Result<(), String> {
        use std::io::Write;
        let path = home.join("runtime/key-server-calls.txt");
        if !path.exists() {
            crate::commands::write_private_file(&path, "")?;
        }
        fs::OpenOptions::new()
            .append(true)
            .open(path)
            .and_then(|mut f| writeln!(f, "{route}"))
            .map_err(|_| "无法记录测试请求".to_string())
    }
    pub(crate) fn available(&self) -> Result<(), String> {
        if matches!(self.mode, Mode::Offline) {
            Err("KEY_NETWORK_ERROR: fixture offline".into())
        } else {
            Ok(())
        }
    }
}
pub(super) struct Server {
    pub home: PathBuf,
    pub session: RuntimeSession,
    pub scenario: Scenario,
}
impl SyncService for Server {
    async fn health(&self) -> Result<Health, String> {
        self.scenario.record(&self.home, "health")?;
        self.scenario.available()?;
        Ok(Health {
            capabilities: if matches!(self.scenario.mode, Mode::Capable) {
                vec![CAPABILITY.into()]
            } else {
                vec![]
            },
            instance: Some(match self.session.deployment() {
                crate::spaces::Deployment::Selfhost { instance, .. } => instance.clone(),
                _ => crate::spaces::InstanceIdentity {
                    id: load(
                        &self.session.storage_root(&self.home),
                        self.session.user_id(),
                    )?
                    .instance_id
                    .unwrap_or_else(|| "cccccccc-cccc-4ccc-8ccc-cccccccccccc".into()),
                    public_key: "fixture-key".into(),
                },
            }),
        })
    }
    async fn snapshot(&self) -> Result<Snapshot, String> {
        self.scenario.record(&self.home, "sync")?;
        self.scenario.available()?;
        Ok(Snapshot {
            complete: true,
            snapshot_at: "2099-01-01T00:00:00.000Z".into(),
            user_id: self.session.user_id().into(),
            instance_id: self.health().await?.instance.unwrap().id,
            keys: vec![],
            notices: vec![],
        })
    }
    async fn values(&self, _: &[KeyMetadata]) -> Result<Values, String> {
        Err("fixture has no cloud values".into())
    }
    async fn create(&self, _: &CreatePlan) -> Result<KeyMetadata, String> {
        Err("fixture is read-only".into())
    }
    async fn ack(&self, _: &[String]) -> Result<(), String> {
        Ok(())
    }
}
