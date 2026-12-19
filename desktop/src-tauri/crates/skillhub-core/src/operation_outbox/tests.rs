use super::*;
use crate::skill_repository::SkillRepository;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use std::io::{Cursor, Read};
use std::process::{Child, Command};
use std::time::Instant;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("skillhub-outbox-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn sign_in(&self, deployment: Deployment, user: &str, generation: u64) -> Outbox {
        let session = runtime_env::new_space_session_at(
            &self.0,
            deployment,
            Some(("test-runtime-token", user)),
            generation,
        )
        .unwrap();
        runtime_env::write_space_session_at(&self.0, &session).unwrap();
        Outbox::open(&self.0, &session).unwrap()
    }

    fn official(&self) -> Outbox {
        self.sign_in(Deployment::Official, &Uuid::new_v4().to_string(), 0)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn avatar() -> Intent {
    Intent::SetAvatar {
        target: AvatarTarget::Author {
            skill_id: Uuid::new_v4(),
        },
        expected_revision: Some(3),
    }
}

fn local_avatar_draft(queue: &Outbox) -> (PathBuf, Uuid, Intent) {
    let root = queue.workspace.join("skills/demo");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("SKILL.md"), "# My Skill\n").unwrap();
    let legacy_id = Uuid::new_v4().to_string();
    crate::commands::library_write_profile(
        &root,
        &crate::SkillHubProfile {
            id: Some(legacy_id.clone()),
            avatar_local_id: Some(legacy_id.clone()),
            scope: Some(crate::spaces::SidecarScope::for_session(&queue.session)),
            ..Default::default()
        },
    )
    .unwrap();
    let fingerprint = crate::commands::library_tree_fingerprint(&root).unwrap();
    let avatar_local_id = queue.ensure_avatar_identity("demo", None).unwrap();
    assert_ne!(avatar_local_id.to_string(), legacy_id);
    assert_eq!(
        fingerprint,
        crate::commands::library_tree_fingerprint(&root).unwrap()
    );
    (
        root,
        avatar_local_id,
        Intent::SetAvatar {
            target: AvatarTarget::Local {
                skill_id: "demo".into(),
                avatar_local_id,
            },
            expected_revision: None,
        },
    )
}

fn bind_local_avatar_fixture(queue: &Outbox, root: &Path, entry: Uuid, revision: u64) {
    let mut profile = crate::commands::library_read_profile_readonly(root).unwrap();
    profile.library_entry_id = Some(entry.to_string());
    profile.library_account_id = Some(queue.session.user_id().to_owned());
    crate::commands::library_write_profile(root, &profile).unwrap();
    let index = crate::library_sync::index::index_path(
        &queue.session.storage_root(&queue.home),
        queue.session.user_id(),
    )
    .unwrap();
    fs::create_dir_all(index.parent().unwrap()).unwrap();
    fs::write(index, serde_json::to_vec(&serde_json::json!({
        "version": 2, "userId": queue.session.user_id(), "entries": {
            (entry.to_string()): { "skillId": "demo", "revision": revision, "cardSha256": "card", "baseline": {
                "contentHash": "unchanged", "executablePaths": [], "profile": { "displayName": "My Skill" }
            } }
        }
    })).unwrap()).unwrap();
}

#[test]
fn avatar_draft_retains_the_newest_image_across_switch_and_restart_and_binds_once() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let user = queue.session.user_id().to_owned();
    let (root, _, intent) = local_avatar_draft(&queue);
    let [first, second, entry] = std::array::from_fn(|_| Uuid::new_v4());
    queue
        .enqueue_avatar(first, intent.clone(), b"crop A")
        .unwrap();
    queue
        .enqueue_avatar(second, intent.clone(), b"crop B")
        .unwrap();
    assert!(queue
        .enqueue_avatar(second, intent, b"other bytes")
        .is_err());
    assert!(queue.claim(second).unwrap().is_none());
    let other = fixture.sign_in(Deployment::Official, &Uuid::new_v4().to_string(), 1);
    assert!(other.jobs().unwrap().is_empty());
    assert!(queue.retained_avatar(second).is_err());

    let recovered = fixture.sign_in(Deployment::Official, &user, 2);
    assert_eq!(
        recovered.retained_avatar(second).unwrap().as_deref(),
        Some(b"crop B".as_slice())
    );
    assert!(recovered.avatar_draft_binding(first).unwrap().is_none());
    assert_eq!(recovered.job_phase(first).unwrap(), Some(Phase::Cancelled));
    assert!(recovered.avatar_draft_binding(second).unwrap().is_none());
    bind_local_avatar_fixture(&recovered, &root, entry, 1);
    let binding = recovered.avatar_draft_binding(second).unwrap().unwrap();
    let target = AvatarTarget::LibraryEntry {
        entry_id: entry,
        author_skill_id: None,
        entry_revision: 1,
    };
    assert!(recovered
        .bind_avatar_draft(second, &binding, target.clone(), 0)
        .unwrap());
    assert!(!recovered
        .bind_avatar_draft(second, &binding, target, 0)
        .unwrap());
    let claim = recovered.claim(second).unwrap().unwrap();
    assert_eq!(claim.job.client_operation_id, second);
    assert_eq!(claim.job.dispatch_revision, Some(0));
    assert!(matches!(claim.input, Some(Input::Avatar(bytes)) if bytes == b"crop B"));
}

#[test]
fn avatar_draft_rechecks_binding_and_later_author_choice_after_network_read() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let (root, _, intent) = local_avatar_draft(&queue);
    let [a, b, entry, author] = std::array::from_fn(|_| Uuid::new_v4());
    queue.enqueue_avatar(a, intent, b"A").unwrap();
    bind_local_avatar_fixture(&queue, &root, entry, 1);
    let stale = queue.avatar_draft_binding(a).unwrap().unwrap();
    let target = AvatarTarget::LibraryEntry {
        entry_id: entry,
        author_skill_id: Some(author),
        entry_revision: 2,
    };
    bind_local_avatar_fixture(&queue, &root, entry, 2);
    assert!(!queue
        .bind_avatar_draft(a, &stale, target.clone(), 0)
        .unwrap());
    let current = queue.avatar_draft_binding(a).unwrap().unwrap();
    queue
        .enqueue_avatar(
            b,
            Intent::SetAvatar {
                target: AvatarTarget::Author { skill_id: author },
                expected_revision: Some(1),
            },
            b"B",
        )
        .unwrap();
    assert!(queue.bind_avatar_draft(a, &current, target, 0).unwrap());
    assert_eq!(queue.job_phase(a).unwrap(), Some(Phase::Cancelled));
    assert!(queue.claim(b).unwrap().is_some());
}

#[test]
fn avatar_draft_unknown_revision_requires_review_and_recreated_sources_cannot_read_it() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let (root, local_id, intent) = local_avatar_draft(&queue);
    let [draft, entry] = std::array::from_fn(|_| Uuid::new_v4());
    queue
        .enqueue_avatar(draft, intent, b"original crop")
        .unwrap();
    let copied = queue.workspace.join("skills/copied");
    fs::create_dir(&copied).unwrap();
    fs::copy(root.join("SKILL.md"), copied.join("SKILL.md")).unwrap();
    fs::copy(root.join(".skillhub.json"), copied.join(".skillhub.json")).unwrap();
    assert!(queue.retained_avatar(draft).unwrap().is_some());
    assert_ne!(
        queue
            .ensure_avatar_identity("copied", Some(local_id))
            .unwrap(),
        local_id
    );
    assert!(queue
        .ensure_avatar_identity("copied", Some(local_id))
        .is_err());
    assert!(queue.retained_avatar(draft).unwrap().is_some());

    bind_local_avatar_fixture(&queue, &root, entry, 1);
    let binding = queue.avatar_draft_binding(draft).unwrap().unwrap();
    let target = AvatarTarget::LibraryEntry {
        entry_id: entry,
        author_skill_id: None,
        entry_revision: 1,
    };
    assert!(queue.bind_avatar_draft(draft, &binding, target, 7).unwrap());
    assert!(queue.claim(draft).unwrap().is_none());
    assert_eq!(
        queue.jobs().unwrap()[0].attention_reason,
        Some(AttentionReason::SelectionRevisionRequired)
    );
    let old_root = queue.workspace.join("old-demo");
    fs::rename(&root, &old_root).unwrap();
    fs::create_dir(&root).unwrap();
    fs::copy(old_root.join("SKILL.md"), root.join("SKILL.md")).unwrap();
    fs::copy(old_root.join(".skillhub.json"), root.join(".skillhub.json")).unwrap();
    assert!(queue.retained_avatar(draft).unwrap().is_none());
}

#[tokio::test]
async fn avatar_draft_runner_reads_exact_binding_and_only_uploads_an_untouched_selection() {
    use crate::operation_runner::{run_lane_pass, Lane};
    use serde_json::{json, Value};
    for (selection_revision, legacy_author) in [(0, false), (7, false), (0, true)] {
        let fixture = Fixture::new();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (deployment, health) = history_test_server(&listener);
        let queue = fixture.sign_in(deployment, &Uuid::new_v4().to_string(), 1);
        let (root, _, intent) = local_avatar_draft(&queue);
        let [id, entry, author] = std::array::from_fn(|_| Uuid::new_v4());
        let image = b"\xff\xd8\xffcrop";
        queue.enqueue_avatar(id, intent, image).unwrap();
        assert!(
            !run_lane_pass(&fixture.0, &queue.session, Lane::Avatar)
                .await
                .unwrap()
                .changed
        );
        if legacy_author {
            let mut profile = crate::commands::library_read_profile_readonly(&root).unwrap();
            profile.server_id = Some(author.to_string());
            profile.server_owner_id = Some(queue.session.user_id().to_owned());
            profile.is_own = Some(true);
            crate::commands::library_write_profile(&root, &profile).unwrap();
        } else {
            bind_local_avatar_fixture(&queue, &root, entry, 1);
        }
        let server = tokio::spawn(async move {
            let (kind, target_id, lookup, listing, target) = if legacy_author {
                (
                    "author",
                    author,
                    "/api/skills",
                    json!([{"id":author,"name":"demo"}]),
                    json!({"kind":"author","skillId":author}),
                )
            } else {
                (
                    "entry",
                    entry,
                    "/api/library",
                    json!({"entries":[{"id":entry,"name":"demo","revision":1,"sourceKind":"local","authorSkillId":author}]}),
                    json!({"kind":"entry","entryId":entry,"expectedRevision":1,"expectedAuthorSkillId":author}),
                )
            };
            let selection_path = format!("/api/skill-avatars/selection/{kind}/{target_id}");
            let check = json!({"avatarUrl":null,"avatarStatus":"none","avatarSource":"generated",
                "selectionRevision":selection_revision,"restorePending":false});
            let missing = if legacy_author {
                ("GET", lookup, Value::Null, Some(("200 OK", json!([]))))
            } else {
                history_request(
                    &listener,
                    "GET",
                    "/health",
                    Value::Null,
                    Some(("200 OK", health.clone())),
                )
                .await;
                history_request(
                    &listener,
                    "GET",
                    lookup,
                    Value::Null,
                    Some(("200 OK", listing.clone())),
                )
                .await;
                (
                    "GET",
                    selection_path.as_str(),
                    Value::Null,
                    Some(("404 Not Found", json!({}))),
                )
            };
            if legacy_author {
                history_request(
                    &listener,
                    "GET",
                    "/health",
                    Value::Null,
                    Some(("200 OK", health.clone())),
                )
                .await;
            }
            history_request(&listener, missing.0, missing.1, missing.2, missing.3).await;
            let mut traffic = vec![
                ("GET", "/health", Value::Null, health.clone()),
                ("GET", lookup, Value::Null, listing),
                ("GET", selection_path.as_str(), Value::Null, check),
            ];
            if selection_revision == 0 {
                traffic.extend([
                    ("GET", "/health", Value::Null, health.clone()),
                    ("POST", "/api/skill-avatars/selection/upload",
                        json!({"clientOperationId":id,"expectedRevision":0,
                            "target":target,
                            "image":{"mimeType":"image/jpeg","dataBase64":BASE64.encode(image)}}),
                        json!({"clientOperationId":id,"status":"completed","resultRef":{"targetId":target_id,"outcome":"applied","revision":1}})),
                    ("GET", "/health", Value::Null, health),
                    ("GET", selection_path.as_str(), Value::Null,
                        json!({"avatarUrl":"/chosen.png","avatarStatus":"ready","avatarSource":"custom","selectionRevision":2,"restorePending":false})),
                ]);
            }
            for (method, path, body, response) in traffic {
                history_request(&listener, method, path, body, Some(("200 OK", response))).await;
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err()
            );
        });
        assert!(
            !run_lane_pass(&fixture.0, &queue.session, Lane::Avatar)
                .await
                .unwrap()
                .changed
        );
        assert_eq!(
            queue.jobs().unwrap()[0].attention_reason,
            Some(AttentionReason::AvatarBindingRequired)
        );
        let expected = if selection_revision == 0 {
            vec![Phase::Pending, Phase::Project, Phase::Complete]
        } else {
            vec![Phase::NeedsAttention]
        };
        for phase in expected {
            assert!(
                run_lane_pass(&fixture.0, &queue.session, Lane::Avatar)
                    .await
                    .unwrap()
                    .changed
            );
            assert_eq!(queue.job_phase(id).unwrap(), Some(phase));
        }
        server.await.unwrap();
        let job = queue.jobs().unwrap().pop().unwrap();
        if selection_revision == 0 {
            assert_eq!(
                job.receipt.unwrap().result["current"]["selectionRevision"],
                2
            );
        } else {
            assert_eq!(
                job.attention_reason,
                Some(AttentionReason::SelectionRevisionRequired)
            );
            assert_eq!(
                queue.retained_avatar(id).unwrap().as_deref(),
                Some(image.as_slice())
            );
        }
    }
}

#[test]
fn avatar_draft_survives_guarded_replacement_but_not_a_copy_of_the_replaced_sidecar() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let (root, local_id, intent) = local_avatar_draft(&queue);
    let draft = Uuid::new_v4();
    queue.enqueue_avatar(draft, intent, b"local crop").unwrap();
    let stage = queue.workspace.join("skills/.staged");
    fs::create_dir(&stage).unwrap();
    fs::write(stage.join("SKILL.md"), "# Synced contents\n").unwrap();
    let mut next = crate::commands::library_read_profile_readonly(&root).unwrap();
    crate::avatar_draft::carry_proof(&root, &stage, &mut next).unwrap();
    crate::commands::library_write_profile(&stage, &next).unwrap();
    assert_eq!(
        queue
            .ensure_avatar_identity("demo", Some(local_id))
            .unwrap(),
        local_id
    );
    let old = queue.workspace.join("old");
    fs::rename(&root, &old).unwrap();
    fs::rename(&stage, &root).unwrap();
    assert_eq!(
        queue.retained_avatar(draft).unwrap().as_deref(),
        Some(b"local crop".as_slice())
    );
    let synced = queue.workspace.join("synced");
    fs::rename(&root, &synced).unwrap();
    fs::create_dir(&root).unwrap();
    fs::copy(synced.join("SKILL.md"), root.join("SKILL.md")).unwrap();
    fs::copy(synced.join(".skillhub.json"), root.join(".skillhub.json")).unwrap();
    assert!(queue.retained_avatar(draft).unwrap().is_none());
}

fn restore() -> Intent {
    Intent::RestoreAvatar {
        target: AvatarTarget::Author {
            skill_id: Uuid::new_v4(),
        },
        expected_revision: Some(3),
    }
}

fn preparation() -> Intent {
    Intent::PrepareVersion {
        local_skill_id: "demo".into(),
        target: VersionTarget::LibraryEntry {
            entry_id: Uuid::new_v4(),
            expected_revision: 1,
            expected_author_skill_id: None,
            share_preparation: None,
        },
        version_label: "1.0.0".into(),
    }
}

fn receipt(id: Uuid) -> Receipt {
    Receipt {
        client_operation_id: id,
        result: serde_json::json!({"versionId": Uuid::new_v4()}),
    }
}

fn expire_lease(outbox: &Outbox, id: Uuid) {
    outbox
        .locked(|| {
            let mut record = outbox.required_record(id)?;
            record.lease.as_mut().unwrap().expires_at_ms = 0;
            outbox.write_record(&record)
        })
        .unwrap();
}

#[test]
fn retries_keep_the_same_request_and_receipt_is_saved_before_projection() {
    let home = Fixture::new();
    let outbox = home.official();
    let id = Uuid::new_v4();
    let intent = avatar();
    outbox
        .enqueue_avatar(id, intent.clone(), b"image A")
        .unwrap();
    assert!(outbox
        .enqueue_avatar(id, intent.clone(), b"image B")
        .is_err());
    assert_eq!(
        outbox.enqueue_avatar(id, intent, b"image A").unwrap().phase,
        Phase::Pending
    );
    let first = outbox.claim(id).unwrap().unwrap();
    assert_eq!(first.action, Action::Dispatch);
    assert!(outbox.renew(&first).unwrap() >= first.expires_at_ms);
    assert!(outbox.claim(id).unwrap().is_none());
    assert!(outbox.cancel(id).is_err());
    expire_lease(&outbox, id);
    assert!(outbox
        .settle(&first, Outcome::Committed(receipt(id)))
        .is_err());
    let recovered = outbox.claim(id).unwrap().unwrap();
    assert_eq!(recovered.action, Action::Verify);
    assert!(recovered.input.is_none());
    assert!(outbox
        .settle(&recovered, Outcome::Committed(receipt(Uuid::new_v4())))
        .is_err());
    let committed = receipt(id);
    outbox
        .settle(&recovered, Outcome::Committed(committed.clone()))
        .unwrap();

    let outbox = Outbox::open(&home.0, &outbox.session).unwrap();
    let projection = outbox.claim(id).unwrap().unwrap();
    assert_eq!(projection.action, Action::Project);
    assert!(projection.job.receipt.as_ref() == Some(&committed));
    assert_eq!(outbox.collect().unwrap(), 0);
    expire_lease(&outbox, id);
    let projection = outbox.claim(id).unwrap().unwrap();
    assert_eq!(projection.action, Action::Project);
    outbox.settle(&projection, Outcome::Projected).unwrap();
    assert!(outbox.claim(id).unwrap().is_none());
    assert!(outbox.retained_input(id).unwrap().is_none());
    assert_eq!(outbox.collect().unwrap(), 7);
    assert_eq!(outbox.jobs().unwrap()[0].phase, Phase::Complete);
}

#[test]
fn dependency_waits_for_original_receipt_and_formal_share_needs_no_local_input() {
    let fixture = Fixture::new();
    let outbox = fixture.official();
    let prepare = Uuid::new_v4();
    let intent = preparation();
    let source = outbox.workspace.join("skills/demo");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("SKILL.md"), "# A").unwrap();
    let token = frozen_version::freeze_for_outbox_test(&source, &outbox.session, "demo", "1.0.0");
    outbox.enqueue_frozen(prepare, intent, &token).unwrap();
    let share = Uuid::new_v4();
    let team_id = Uuid::new_v4();
    let membership_id = Uuid::new_v4();
    outbox
        .enqueue(
            share,
            Intent::ShareVersion {
                source: ShareSource::Prepared {
                    operation_id: prepare,
                    expected_skill_id: None,
                    previous_share: None,
                },
                team_id,
                expected_share_revision: 0,
                membership_id,
            },
        )
        .unwrap();
    let formal = Uuid::new_v4();
    outbox
        .enqueue(
            formal,
            Intent::ShareVersion {
                source: ShareSource::Formal {
                    skill_id: Uuid::new_v4(),
                    version_id: Uuid::new_v4(),
                },
                team_id,
                expected_share_revision: 7,
                membership_id,
            },
        )
        .unwrap();
    assert!(outbox.claim(formal).unwrap().unwrap().input.is_none());
    assert!(outbox.claim(share).unwrap().is_none());
    let dispatch = outbox.claim(prepare).unwrap().unwrap();
    let accepted = receipt(prepare);
    outbox
        .settle(&dispatch, Outcome::Committed(accepted.clone()))
        .unwrap();
    let share = outbox.claim(share).unwrap().unwrap();
    assert!(share.dependency_receipt == Some(accepted));
    assert!(share.input.is_none());
}

#[test]
fn retry_after_and_attempt_budget_survive_reopening() {
    let home = Fixture::new();
    let outbox = home.official();
    let id = Uuid::new_v4();
    outbox.enqueue(id, restore()).unwrap();
    let dispatch = outbox.claim(id).unwrap().unwrap();
    let now = now_ms().unwrap();
    outbox
        .settle(
            &dispatch,
            Outcome::Uncertain {
                retry_after: Duration::from_secs(60),
            },
        )
        .unwrap();
    let outbox = Outbox::open(&home.0, &outbox.session).unwrap();
    assert!(outbox.jobs().unwrap()[0].next_attempt_at_ms >= now + 60_000);
    assert!(outbox.claim(id).unwrap().is_none());
    for failure in 1..MAX_FAILURES {
        outbox
            .locked(|| {
                let mut record = outbox.required_record(id)?;
                record.job.next_attempt_at_ms = 0;
                outbox.write_record(&record)
            })
            .unwrap();
        let check = outbox.claim(id).unwrap().unwrap();
        let expected = if failure == 1 {
            Action::Verify
        } else {
            Action::Dispatch
        };
        assert_eq!(check.action, expected);
        let retry_after = Duration::ZERO;
        let outcome = if check.action == Action::Verify {
            Outcome::VerifiedRetry { retry_after }
        } else {
            Outcome::Retry { retry_after }
        };
        outbox.settle(&check, outcome).unwrap();
    }
    assert_eq!(outbox.jobs().unwrap()[0].phase, Phase::NeedsAttention);
    assert!(outbox.claim(id).unwrap().is_none());
}

#[test]
fn account_space_instance_and_live_session_are_checked() {
    let home = Fixture::new();
    let first = home.official();
    let id = Uuid::new_v4();
    first.enqueue(id, restore()).unwrap();
    let claim = first.claim(id).unwrap().unwrap();
    let other = home.official();
    assert!(other.jobs().unwrap().is_empty());
    assert!(first.jobs().is_err());
    assert!(first
        .settle(&claim, Outcome::Committed(receipt(id)))
        .is_err());
    let returned = home.sign_in(Deployment::Official, first.session.user_id(), 2);
    assert_eq!(returned.jobs().unwrap()[0].phase, Phase::Verify);
    assert!(returned
        .settle(&claim, Outcome::Committed(receipt(id)))
        .is_err());
    expire_lease(&returned, id);
    let new_claim = returned.claim(id).unwrap().unwrap();
    assert_eq!(new_claim.action, Action::Verify);
    assert!(returned
        .settle(&claim, Outcome::Committed(receipt(id)))
        .is_err());

    let selfhost = |origin: &str| Deployment::Selfhost {
        origin: origin.into(),
        initial_origin: origin.into(),
        instance: crate::spaces::InstanceIdentity {
            id: Uuid::new_v4().to_string(),
            public_key: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([1; 32]),
        },
    };
    let deployment = selfhost("https://selfhost.example");
    let a = home.sign_in(deployment.clone(), first.session.user_id(), 3);
    assert!(a.jobs().unwrap().is_empty());
    a.enqueue(id, restore()).unwrap();
    let b = home.sign_in(
        selfhost("https://another.example"),
        first.session.user_id(),
        4,
    );
    assert!(b.jobs().unwrap().is_empty());
    let replacement = home.sign_in(
        selfhost("https://selfhost.example"),
        first.session.user_id(),
        5,
    );
    assert_eq!(a.workspace, replacement.workspace);
    assert_ne!(a.root, replacement.root);
    assert!(replacement.jobs().unwrap().is_empty());
    let again = home.sign_in(deployment, first.session.user_id(), 6);
    assert_eq!(again.jobs().unwrap().len(), 1);
    let guest = runtime_env::new_space_session_at(&home.0, Deployment::Local, None, 7).unwrap();
    runtime_env::write_space_session_at(&home.0, &guest).unwrap();
    assert!(Outbox::open(&home.0, &guest).is_err());
}

#[test]
fn budget_and_collection_keep_all_references_and_fail_closed_on_corruption() {
    let home = Fixture::new();
    let mut outbox = home.official();
    outbox.cache_bytes = 8;
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    let c = Uuid::new_v4();
    outbox.enqueue_avatar(a, avatar(), b"shared").unwrap();
    outbox.enqueue_avatar(b, avatar(), b"shared").unwrap();
    outbox.cancel(a).unwrap();
    assert_eq!(outbox.collect().unwrap(), 0);
    assert!(outbox.enqueue_avatar(c, avatar(), b"new").is_err());
    assert!(outbox.claim(c).is_err());
    outbox.cancel(b).unwrap();
    // Admission reclaims the completed input to stay within budget.
    outbox.enqueue_avatar(c, avatar(), b"new").unwrap();
    assert_eq!(outbox.cache_usage().unwrap(), 3);
    let blob = outbox.blob_path(&sha256(b"new"));
    fs::write(&blob, "bad").unwrap();
    assert!(outbox.claim(c).unwrap().is_none());
    assert_eq!(
        outbox
            .jobs()
            .unwrap()
            .iter()
            .find(|job| job.client_operation_id == c)
            .unwrap()
            .phase,
        Phase::NeedsAttention
    );
    assert_eq!(outbox.collect().unwrap(), 0);

    // A snapshot published just before a crash can be reclaimed, but a
    // corrupt record may still reference it, so garbage collection stops.
    let orphan = outbox.blob_path(&sha256(b"orphan"));
    write_file(&orphan, b"orphan").unwrap();
    let record = outbox.record_dir(c).join(RECORD_FILE);
    let contents = fs::read_to_string(&record).unwrap();
    let different = contents.replace("\"expectedRevision\":3", "\"expectedRevision\":4");
    assert_ne!(contents, different);
    fs::write(&record, &different).unwrap();
    let healthy = Uuid::new_v4();
    outbox.enqueue(healthy, restore()).unwrap();
    let scan = outbox.scan_jobs().unwrap();
    assert_eq!(scan.unreadable_operation_ids, vec![c]);
    assert!(scan
        .jobs
        .iter()
        .any(|job| job.client_operation_id == healthy));
    assert!(outbox
        .jobs()
        .unwrap()
        .iter()
        .all(|job| job.client_operation_id != c));
    assert!(outbox.claim(c).is_err());
    let dispatch = outbox.claim(healthy).unwrap().unwrap();
    assert_eq!(dispatch.action, Action::Dispatch);
    outbox
        .settle(&dispatch, Outcome::Committed(receipt(healthy)))
        .unwrap();
    let projection = outbox.claim(healthy).unwrap().unwrap();
    outbox.settle(&projection, Outcome::Projected).unwrap();
    assert!(outbox.collect().is_err());
    assert!(orphan.is_file());
    assert!(blob.is_file());
    assert_eq!(fs::read_to_string(record).unwrap(), different);
}

#[test]
fn interrupted_admission_reclaims_only_recognizable_unreferenced_files() {
    let home = Fixture::new();
    let outbox = home.official();
    outbox
        .locked(|| {
            let blob = outbox.blob_path(&sha256(b"A"));
            write_file(&blob, b"A")?;
            let dir = outbox.record_dir(Uuid::new_v4());
            ensure_directory(&dir)?;
            write_file(
                &dir.join(format!(".{RECORD_FILE}.{}.tmp", Uuid::new_v4())),
                b"partial",
            )?;
            write_file(&outbox.blobs().join("unrecognized"), b"keep")
        })
        .unwrap();
    assert!(outbox.jobs().unwrap().is_empty());
    assert_eq!(outbox.collect().unwrap(), 8);
    assert!(outbox.blobs().join("unrecognized").is_file());
}

#[cfg(unix)]
#[test]
fn linked_operation_paths_are_refused_without_reading_or_cleaning_the_target() {
    let home = Fixture::new();
    let outbox = home.official();
    let id = Uuid::new_v4();
    outbox.enqueue_avatar(id, avatar(), b"image").unwrap();
    let outside = home.0.join("outside");
    write_file(&outside, b"keep").unwrap();
    let blob = outbox.blob_path(&sha256(b"image"));
    fs::remove_file(&blob).unwrap();
    std::os::unix::fs::symlink(&outside, &blob).unwrap();
    assert!(outbox.claim(id).unwrap().is_none());
    outbox.cancel(id).unwrap();
    assert!(outbox.collect().is_err());
    assert_eq!(fs::read(outside).unwrap(), b"keep");
}

struct Worker(Child);

impl Worker {
    fn launch(home: &Path, role: &str, operation: Uuid) -> Self {
        Self(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "operation_outbox::tests::worker_process",
                    "--nocapture",
                ])
                .env("SKILLHUB_OUTBOX_TEST_ROOT", home)
                .env("SKILLHUB_OUTBOX_TEST_ROLE", role)
                .env("SKILLHUB_OUTBOX_TEST_OPERATION", operation.to_string())
                .spawn()
                .unwrap(),
        )
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn worker_process() {
    let Some(home) = std::env::var_os("SKILLHUB_OUTBOX_TEST_ROOT") else {
        return;
    };
    let home = PathBuf::from(home);
    let role = std::env::var("SKILLHUB_OUTBOX_TEST_ROLE").unwrap();
    let id = Uuid::parse_str(&std::env::var("SKILLHUB_OUTBOX_TEST_OPERATION").unwrap()).unwrap();
    let session = runtime_env::runtime_session_snapshot_at(&home).unwrap();
    let outbox = Outbox::open(&home, &session).unwrap();
    match role.as_str() {
        "freeze" => {
            let source = outbox.workspace.join("skills/demo");
            let token = frozen_version::freeze_for_outbox_test(&source, &session, "demo", "1.0.0");
            outbox.enqueue_frozen(id, preparation(), &token).unwrap();
        }
        "claim" => {
            assert_eq!(outbox.claim(id).unwrap().unwrap().action, Action::Dispatch);
        }
        "contend" => {
            assert!(outbox.claim(id).unwrap().is_none());
            return;
        }
        "contend-lock" => {
            assert!(outbox.claim(id).is_err_and(|error| error == BUSY));
            return;
        }
        _ => panic!("Unknown worker role"),
    }
    fs::write(home.join("ready"), role).unwrap();
    std::thread::park_timeout(Duration::from_secs(60));
}

fn await_marker(home: &Path, worker: &mut Worker, role: &str) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while fs::read_to_string(home.join("ready")).as_deref().ok() != Some(role) {
        assert!(
            worker.0.try_wait().unwrap().is_none(),
            "{role} worker exited early"
        );
        assert!(
            Instant::now() < deadline,
            "{role} worker did not signal readiness"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn killed_workers_recover_exact_frozen_bytes_and_only_one_process_claims() {
    let home = Fixture::new();
    let outbox = home.official();
    let id = Uuid::new_v4();
    let source = outbox.workspace.join("skills/demo");
    fs::create_dir_all(source.join(".skillhub")).unwrap();
    fs::write(source.join(".skillhub/private"), "private fixture").unwrap();
    let original =
        "---\nname: demo\nmetadata:\n  skillhub:\n    env:\n      - key: A_KEY\n---\n# A\r\n";
    fs::write(source.join("SKILL.md"), original).unwrap();
    fs::write(source.join("run.sh"), b"echo A\r\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(source.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Seed executable mode in Git so the fixture represents it on NTFS too.
    crate::source_edits::snapshot(&source, "baseline").unwrap();
    {
        let repo = SkillRepository::open(&source).unwrap();
        let mut index = repo.index().unwrap();
        let mut entry = index.get_path(Path::new("run.sh"), 0).unwrap();
        entry.mode = 0o100755;
        index.add(&entry).unwrap();
        index.write().unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let parent = repo.head().unwrap().peel_to_commit().unwrap();
        let sig = git2::Signature::now("Test", "test@example.invalid").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "executable", &tree, &[&parent])
            .unwrap();
    }

    let mut worker = Worker::launch(&home.0, "freeze", id);
    await_marker(&home.0, &mut worker, "freeze");
    drop(worker);
    fs::write(source.join("SKILL.md"), "# B").unwrap();
    fs::write(source.join("run.sh"), b"echo B").unwrap();
    fs::remove_dir_all(source.join(".git")).unwrap();

    // Read the accepted snapshot without a live token, Git or original worktree bytes.
    let Some(Input::Frozen(frozen)) = outbox.retained_input(id).unwrap() else {
        panic!("Expected frozen input")
    };
    let zip = BASE64.decode(frozen.package.base64).unwrap();
    assert_eq!(sha256(&zip), frozen.package.sha256);
    assert_eq!(frozen.skill_md, original);
    assert_eq!(frozen.package.executable_paths, vec!["run.sh"]);
    assert_eq!(frozen.env_dependencies[0].key, "A_KEY");
    let mut archive = zip::ZipArchive::new(Cursor::new(zip)).unwrap();
    assert!(archive.by_name(".skillhub/private").is_err());
    let mut run = archive.by_name("run.sh").unwrap();
    let mut script = Vec::new();
    run.read_to_end(&mut script).unwrap();
    assert_eq!(script, b"echo A\r\n");
    assert_ne!(run.unix_mode().unwrap() & 0o111, 0);

    outbox
        .locked(|| {
            let mut contender = Worker::launch(&home.0, "contend-lock", id);
            assert!(contender.0.wait().unwrap().success());
            Ok(())
        })
        .unwrap();
    let mut worker = Worker::launch(&home.0, "claim", id);
    await_marker(&home.0, &mut worker, "claim");
    let mut contender = Worker::launch(&home.0, "contend", id);
    assert!(contender.0.wait().unwrap().success());
    drop(worker);
    expire_lease(&outbox, id);
    let recovered = outbox.claim(id).unwrap().unwrap();
    assert_eq!(recovered.action, Action::Verify);
    let retry_after = Duration::ZERO;
    outbox
        .settle(&recovered, Outcome::VerifiedRetry { retry_after })
        .unwrap();
    outbox
        .locked(|| {
            let mut record = outbox.required_record(id)?;
            record.job.next_attempt_at_ms = 0;
            outbox.write_record(&record)
        })
        .unwrap();
    let replay = outbox.claim(id).unwrap().unwrap();
    let Some(Input::Frozen(replayed)) = replay.input else {
        panic!("Expected replay to load the original input")
    };
    assert_eq!(replayed.package.sha256, frozen.package.sha256);
    assert_eq!(replayed.skill_md, original);
}

#[test]
fn missing_avatar_revision_is_a_recoverable_draft_and_newer_selections_coalesce() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let target = AvatarTarget::Author {
        skill_id: Uuid::new_v4(),
    };
    let intent = |revision| Intent::SetAvatar {
        target: target.clone(),
        expected_revision: revision,
    };
    // Scan the active predecessor before the newer unsent selection.
    let [first, second, draft, latest] = [1, 2, 3, 4].map(Uuid::from_u128);
    queue
        .enqueue_avatar(first, intent(Some(2)), b"first")
        .unwrap();
    let sent = queue.claim(first).unwrap().unwrap();
    queue
        .enqueue_avatar(second, intent(Some(2)), b"second")
        .unwrap();
    let draft_result = queue.enqueue_avatar(draft, intent(None), b"draft").unwrap();
    assert_eq!(
        draft_result.attention_reason,
        Some(AttentionReason::SelectionRevisionRequired)
    );
    assert!(queue.claim(draft).unwrap().is_none());
    assert!(queue.claim(second).unwrap().is_none());
    let reopened = Outbox::open(&fixture.0, &queue.session).unwrap();
    assert_eq!(
        reopened.retained_avatar(draft).unwrap().as_deref(),
        Some(b"draft".as_slice())
    );
    assert!(reopened.retry(draft).is_err());
    queue
        .settle(
            &sent,
            Outcome::Committed(Receipt {
                client_operation_id: first,
                result: serde_json::json!({"resultRef":{"outcome":"applied","revision":3}}),
            }),
        )
        .unwrap();
    reopened
        .enqueue_avatar(latest, intent(Some(2)), b"latest")
        .unwrap();
    reopened.cancel(draft).unwrap();
    let latest_claim = reopened.claim(latest).unwrap().unwrap();
    assert_eq!(latest_claim.job.dispatch_revision, Some(3));
    assert_eq!(reopened.job_phase(second).unwrap(), Some(Phase::Cancelled));
}

#[test]
fn history_selection_waits_for_avatar_writes_without_rebasing_the_reviewed_revision() {
    use serde_json::json;

    let fixture = Fixture::new();
    let queue = fixture.official();
    let [skill, upload, reset, history, history_id] = std::array::from_fn(|_| Uuid::new_v4());
    let target = AvatarTarget::Author { skill_id: skill };
    queue
        .enqueue_avatar(
            upload,
            Intent::SetAvatar {
                target: target.clone(),
                expected_revision: Some(2),
            },
            b"original",
        )
        .unwrap();
    let sent = queue.claim(upload).unwrap().unwrap();
    queue
        .enqueue(
            reset,
            Intent::RestoreAvatar {
                target: AvatarTarget::LibraryEntry {
                    entry_id: Uuid::new_v4(),
                    author_skill_id: Some(skill),
                    entry_revision: 1,
                },
                expected_revision: Some(2),
            },
        )
        .unwrap();
    let wire = json!({"type":"selectAvatarHistory","target":{"type":"author","skillId":skill},
        "expectedRevision":2,"historyId":history_id});
    let intent: Intent = serde_json::from_value(wire.clone()).unwrap();
    assert!(queue
        .enqueue_avatar(history, intent.clone(), b"image")
        .is_err());
    queue.enqueue(history, intent).unwrap();

    let reopened = Outbox::open(&fixture.0, &queue.session).unwrap();
    assert!(reopened.claim(reset).unwrap().is_none());
    assert_eq!(reopened.job_phase(reset).unwrap(), Some(Phase::Cancelled));
    assert!(reopened.claim(history).unwrap().is_none());
    queue
        .settle(
            &sent,
            Outcome::Committed(Receipt {
                client_operation_id: upload,
                result: json!({"resultRef":{"outcome":"applied","revision":3}}),
            }),
        )
        .unwrap();
    let claim = reopened.claim(history).unwrap().unwrap();
    assert!(claim.input.is_none());
    assert_eq!(claim.job.dispatch_revision, Some(2));
    assert_eq!(serde_json::to_value(claim.job.intent).unwrap(), wire);
}

#[test]
fn idempotent_saved_admission_reads_the_original_before_a_changed_worktree() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let root = queue.workspace.join("skills/demo");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("SKILL.md"), "# First saved content\n").unwrap();
    crate::source_edits::snapshot(&root, "saved").unwrap();
    let repo = SkillRepository::open(&root).unwrap();
    let commit = repo.head().unwrap().peel_to_commit().unwrap();
    let hash = commit.id().to_string();
    let content = crate::version_policy::commit_content(&repo, &commit).unwrap();
    let [local, entry, request, id] = std::array::from_fn(|_| Uuid::new_v4());
    let mut profile = crate::SkillHubProfile {
        id: Some(local.to_string()),
        scope: Some(crate::spaces::SidecarScope::for_session(&queue.session)),
        library_entry_id: Some(entry.to_string()),
        library_account_id: Some(queue.session.user_id().to_owned()),
        ..Default::default()
    };
    profile.version_metadata.commits.insert(
        hash.clone(),
        crate::version_policy::CommitVersion {
            label: "1.0.0".into(),
            original_label: "1.0.0".into(),
            content,
            receipt: None,
            formal_version_id: None,
            pending: Some(crate::version_policy::VersionIntent::Save {
                request_id: request.to_string(),
                allocation: "manual".into(),
                label: "1.0.0".into(),
                card_sha256: String::new(),
            }),
        },
    );
    crate::commands::write_version_profile_at(&root, &profile).unwrap();
    let intent = Intent::PrepareVersion {
        local_skill_id: "demo".into(),
        version_label: "1.0.0".into(),
        target: VersionTarget::LibraryEntry {
            entry_id: entry,
            expected_revision: 1,
            expected_author_skill_id: None,
            share_preparation: None,
        },
    };
    let share_id = Uuid::new_v4();
    let share_intent = Intent::ShareVersion {
        source: ShareSource::Prepared {
            operation_id: id,
            expected_skill_id: None,
            previous_share: None,
        },
        team_id: Uuid::new_v4(),
        membership_id: Uuid::new_v4(),
        expected_share_revision: 0,
    };
    let admit = |queue: &Outbox| {
        queue.enqueue_share(
            ShareAdmission {
                id: share_id,
                intent: share_intent.clone(),
            },
            Vec::new(),
            Some(SharePreparation {
                id,
                intent: intent.clone(),
                receipt: Some(request),
                git_hash: Some(hash.clone()),
            }),
        )
    };
    let original = admit(&queue).unwrap();
    assert_eq!(queue.jobs().unwrap().len(), 2);
    assert!(queue.claim(share_id).unwrap().is_none());
    fs::write(root.join("SKILL.md"), "# Later working copy\n").unwrap();
    let reopened = Outbox::open(&fixture.0, &queue.session).unwrap();
    let retry = admit(&reopened).unwrap();
    assert_eq!(original.sequence, retry.sequence);
    assert!(reopened
        .enqueue_saved(id, intent, Some(Uuid::new_v4()), Some(&hash))
        .is_err());
    let Some(Input::Frozen(snapshot)) = reopened.retained_input(id).unwrap() else {
        panic!("missing snapshot")
    };
    assert_eq!(snapshot.skill_md, "# First saved content\n");
}

#[tokio::test]
async fn targeted_personal_share_admission_requires_saved_head_and_retains_the_previous_author() {
    use crate::operation_runner::{run_lane_pass, Lane};
    use serde_json::{json, Value};
    let fixture = Fixture::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (deployment, mut health) = history_test_server(&listener);
    health["capabilities"] = json!([
        "operations.receipts.v1",
        "teams.skill-share-pinned.v1",
        "library.prepare-personal-share.v1"
    ]);
    let queue = fixture.sign_in(deployment, &Uuid::new_v4().to_string(), 1);
    let root = queue.workspace.join("skills/demo");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("SKILL.md"), "# Legacy saved content\n").unwrap();
    crate::source_edits::snapshot(&root, "external snapshot").unwrap();
    let [local, entry, previous, id] = std::array::from_fn(|_| Uuid::new_v4());
    let profile = crate::SkillHubProfile {
        id: Some(local.to_string()),
        scope: Some(crate::spaces::SidecarScope::for_session(&queue.session)),
        library_entry_id: Some(entry.to_string()),
        library_account_id: Some(queue.session.user_id().to_owned()),
        server_id: Some(previous.to_string()),
        server_owner_id: Some(queue.session.user_id().to_owned()),
        ..Default::default()
    };
    crate::commands::write_version_profile_at(&root, &profile).unwrap();
    let (hash, _) =
        frozen_version::capture_at(&root, "legacy save", "0.1.0", &profile.version_metadata)
            .unwrap();
    let repo = SkillRepository::open(&root).unwrap();
    repo.head()
        .unwrap()
        .set_target(git2::Oid::from_str(&hash).unwrap(), "save fixture HEAD")
        .unwrap();
    let stored = crate::commands::library_read_profile_readonly(&root).unwrap();
    let saved = crate::version_policy::saved_current(&root, &stored.version_metadata).unwrap();
    assert_eq!(saved.label, "0.1.0");
    assert!(saved.receipt.is_none() && saved.pending.is_none());
    let intent = |share_preparation| Intent::PrepareVersion {
        local_skill_id: "demo".into(),
        version_label: "0.1.0".into(),
        target: VersionTarget::LibraryEntry {
            entry_id: entry,
            expected_revision: 6,
            expected_author_skill_id: None,
            share_preparation,
        },
    };
    let share = PersonalSharePreparation {
        team_id: Uuid::new_v4(),
        membership_id: Uuid::new_v4(),
        previous_skill_id: Some(previous),
    };
    assert!(queue
        .enqueue_saved(id, intent(None), None, Some(&hash))
        .is_err());
    assert!(queue
        .enqueue_saved(id, intent(Some(share.clone())), None, None)
        .is_err());
    assert!(queue
        .enqueue_saved(id, intent(Some(share.clone())), None, Some(&"0".repeat(40)))
        .is_err());
    fs::write(root.join("SKILL.md"), "# Draft\n").unwrap();
    assert!(queue
        .enqueue_saved(id, intent(Some(share.clone())), None, Some(&hash))
        .is_err());
    fs::write(root.join("SKILL.md"), "# Legacy saved content\n").unwrap();
    let [primary, secondary, second_team, second_membership] =
        std::array::from_fn(|_| Uuid::new_v4());
    let shares = |prep, team_id, membership_id, share_id, revision| ShareAdmission {
        id: share_id,
        intent: Intent::ShareVersion {
            source: ShareSource::Prepared {
                operation_id: prep,
                expected_skill_id: None,
                previous_share: Some(PreviousShare {
                    skill_id: previous,
                    expected_share_revision: revision,
                }),
            },
            team_id,
            membership_id,
            expected_share_revision: 0,
        },
    };
    let admit = |queue: &Outbox, git_hash, prep| {
        queue.enqueue_share(
            shares(prep, share.team_id, share.membership_id, primary, 2),
            vec![shares(prep, second_team, second_membership, secondary, 4)],
            Some(SharePreparation {
                id: prep,
                intent: intent(Some(share.clone())),
                receipt: None,
                git_hash: Some(git_hash),
            }),
        )
    };
    assert!(admit(&queue, "0".repeat(40), id).is_err());
    let mut insufficient = Outbox::open(&fixture.0, &queue.session).unwrap();
    insufficient.cache_bytes = 0;
    assert!(admit(&insufficient, hash.clone(), id).is_err());
    assert!(queue.jobs().unwrap().is_empty());
    // A legacy enqueue could stop after preparation. It must never share by
    // itself, and the new confirmation can reuse its exact saved selection.
    queue
        .enqueue_saved(id, intent(Some(share.clone())), None, Some(&hash))
        .unwrap();
    assert_eq!(queue.jobs().unwrap().len(), 1);
    let new_prep = Uuid::new_v4();
    let job = admit(&queue, hash.clone(), new_prep).unwrap();
    assert_eq!(job.intent.dependency(), Some(id));
    assert_eq!(
        admit(&queue, hash.clone(), new_prep).unwrap().sequence,
        job.sequence
    );
    assert!(admit(&queue, "0".repeat(40), new_prep).is_err());
    assert_eq!(queue.jobs().unwrap().len(), 3);
    assert!(queue.claim(primary).unwrap().is_none());
    assert!(queue.claim(secondary).unwrap().is_none());
    let claim = queue.claim(id).unwrap().unwrap();
    let saved = claim.preparation.as_ref().unwrap();
    assert_eq!(saved.author_skill_id, None);
    assert!(
        matches!(saved.selection, SavedSelection::PendingSave { id: request, ref allocation }
        if request == id && allocation == "manual")
    );
    let Some(Input::Frozen(package)) = &claim.input else {
        panic!("missing frozen package")
    };
    assert_eq!(package.skill_md, "# Legacy saved content\n");
    assert_eq!(
        crate::version_policy::head(&root).as_deref(),
        Some(hash.as_str())
    );
    let [author, version] = std::array::from_fn(|_| Uuid::new_v4());
    queue
        .settle(
            &claim,
            Outcome::Committed(Receipt {
                client_operation_id: id,
                result: json!({"skillId":author, "versionId":version, "personalShare":share}),
            }),
        )
        .unwrap();
    let server = tokio::spawn(async move {
        for (share_id, team_id, membership_id, previous_revision) in [
            (primary, share.team_id, share.membership_id, 2),
            (secondary, second_team, second_membership, 4),
        ] {
            let state = json!({"shared":true,"versionId":version,"version":"0.1.0","shareRevision":1,"membershipId":membership_id});
            for _ in 0..2 {
                history_request(
                    &listener,
                    "GET",
                    "/health",
                    Value::Null,
                    Some(("200 OK", health.clone())),
                )
                .await;
            }
            history_request(&listener, "POST", &format!("/api/skills/{author}/shares/pinned"),
                json!({"clientOperationId":share_id,"teamId":team_id,"versionId":version,
                    "expectedShareRevision":0,"membershipId":membership_id,
                    "previousShare":{"skillId":previous,"expectedShareRevision":previous_revision}}),
                Some(("200 OK", json!({"receipt":{"kind":"share.pin","clientOperationId":share_id,
                    "status":"completed","resultRef":{"targetId":author,"outcome":"applied","versionId":version,"revision":1}}}))),
            ).await;
            for _ in 0..2 {
                history_request(
                    &listener,
                    "GET",
                    "/health",
                    Value::Null,
                    Some(("200 OK", health.clone())),
                )
                .await;
            }
            history_request(
                &listener,
                "GET",
                &format!("/api/skills/{author}/share-state/{team_id}"),
                Value::Null,
                Some(("200 OK", state)),
            )
            .await;
        }
    });
    for share_id in [primary, secondary] {
        for phase in [Phase::Project, Phase::Complete] {
            assert!(
                run_lane_pass(&fixture.0, &queue.session, Lane::Share)
                    .await
                    .unwrap()
                    .changed
            );
            assert_eq!(queue.job_phase(share_id).unwrap(), Some(phase));
        }
    }
    server.await.unwrap();
}

#[test]
fn share_admission_recovers_a_batch_after_only_one_record_reached_disk() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    let [first, second, skill_id, version_id] = std::array::from_fn(|_| Uuid::new_v4());
    let share = |id| ShareAdmission {
        id,
        intent: Intent::ShareVersion {
            source: ShareSource::Formal {
                skill_id,
                version_id,
            },
            team_id: Uuid::new_v4(),
            membership_id: Uuid::new_v4(),
            expected_share_revision: 6,
        },
    };
    queue
        .enqueue_share(share(first), vec![share(second)], None)
        .unwrap();
    let journal = queue.root.join("share-admission.record");
    let secondary = queue.record_dir(second).join(RECORD_FILE);
    queue
        .locked(|| {
            let records = vec![
                queue.required_record(first)?,
                queue.required_record(second)?,
            ];
            write_file(&journal, &checked_encode(&records)?)?;
            remove_file(&secondary)?;
            runtime_env::sync_directory(secondary.parent().unwrap())
        })
        .unwrap();
    assert!(!secondary.exists());
    let reopened = Outbox::open(&fixture.0, &queue.session).unwrap();
    assert!(reopened.claim(first).unwrap().is_some());
    let claim = reopened.claim(second).unwrap().unwrap();
    assert!(matches!(claim.job.intent, Intent::ShareVersion {
        source: ShareSource::Formal { skill_id: saved_skill, version_id: saved_version },
        expected_share_revision: 6, ..
    } if saved_skill == skill_id && saved_version == version_id));
    assert!(!journal.exists());
}

#[test]
fn confirmed_share_waits_for_queue_writers() {
    let fixture = Fixture::new();
    let queue = fixture.official();
    assert!(queue.jobs().unwrap().is_empty());
    let held = crate::skill_lock::acquire_file(&queue.root.join("queue.lock"), true)
        .unwrap()
        .unwrap();
    let (start, entered) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let id = Uuid::new_v4();
        start.send(()).unwrap();
        queue.enqueue_share(
            ShareAdmission {
                id,
                intent: Intent::ShareVersion {
                    source: ShareSource::Formal {
                        skill_id: Uuid::new_v4(),
                        version_id: Uuid::new_v4(),
                    },
                    team_id: Uuid::new_v4(),
                    membership_id: Uuid::new_v4(),
                    expected_share_revision: 0,
                },
            },
            Vec::new(),
            None,
        )
    });
    entered.recv().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    assert!(!worker.is_finished());
    drop(held);
    assert!(worker.join().unwrap().is_ok());
}

#[tokio::test]
async fn restarted_executor_reads_historical_share_and_preserves_later_revocation() {
    use crate::operation_runner::{run_lane_pass, Lane};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let fixture = Fixture::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let instance = crate::spaces::InstanceIdentity {
        id: Uuid::new_v4().to_string(),
        public_key: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([1; 32]),
    };
    let deployment = Deployment::Selfhost {
        origin: origin.clone(),
        initial_origin: origin,
        instance: instance.clone(),
    };
    let user = Uuid::new_v4().to_string();
    let queue = fixture.sign_in(deployment.clone(), &user, 1);
    let [id, skill, version, team, membership] = std::array::from_fn(|_| Uuid::new_v4());
    queue
        .enqueue_share(
            ShareAdmission {
                id,
                intent: Intent::ShareVersion {
                    source: ShareSource::Formal {
                        skill_id: skill,
                        version_id: version,
                    },
                    team_id: team,
                    expected_share_revision: 0,
                    membership_id: membership,
                },
            },
            Vec::new(),
            None,
        )
        .unwrap();
    let original = queue.claim(id).unwrap().unwrap();
    assert_eq!(original.action, Action::Dispatch);
    let other = fixture.sign_in(deployment.clone(), &Uuid::new_v4().to_string(), 2);
    assert!(other.jobs().unwrap().is_empty());
    assert!(queue
        .settle(&original, Outcome::Committed(receipt(id)))
        .is_err());
    let recovered = fixture.sign_in(deployment, &user, 3);
    expire_lease(&recovered, id);

    let server = tokio::spawn(async move {
        for expected in [
            "/health".to_owned(),
            format!("/api/operations/share.pin/{id}"),
            "/health".to_owned(),
            format!("/api/skills/{skill}/share-state/{team}"),
        ] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut request = String::new();
            socket.read_line(&mut request).await.unwrap();
            assert!(
                request.starts_with(&format!("GET {expected} ")),
                "{request}"
            );
            let mut authorized = false;
            loop {
                let mut line = String::new();
                if socket.read_line(&mut line).await.unwrap() == 0 || line == "\r\n" {
                    break;
                }
                authorized |= line
                    .to_ascii_lowercase()
                    .starts_with("authorization: bearer ");
            }
            assert_eq!(authorized, expected != "/health");
            let body = if expected == "/health" {
                serde_json::json!({"profile":"selfhost","instance":instance,"capabilities":["operations.receipts.v1","teams.skill-share-pinned.v1"]})
            } else if expected.contains("/operations/") {
                serde_json::json!({"kind":"share.pin","clientOperationId":id,"status":"completed","resultRef":{"targetId":skill,"outcome":"applied","versionId":version,"revision":1}})
            } else {
                serde_json::json!({"shared":false,"versionId":null,"version":null,"shareRevision":2,"membershipId":membership})
            }.to_string();
            socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
    });
    let held = crate::skill_lock::acquire_file(&recovered.root.join("queue.lock"), true)
        .unwrap()
        .unwrap();
    let (share, avatar, preparation, _) = tokio::join!(
        run_lane_pass(&fixture.0, &recovered.session, Lane::Share),
        run_lane_pass(&fixture.0, &recovered.session, Lane::Avatar),
        run_lane_pass(&fixture.0, &recovered.session, Lane::Preparation),
        async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            drop(held);
        },
    );
    assert!(share.unwrap().changed);
    assert!(!avatar.unwrap().changed);
    assert!(!preparation.unwrap().changed);
    assert_eq!(recovered.job_phase(id).unwrap(), Some(Phase::Project));
    assert!(
        run_lane_pass(&fixture.0, &recovered.session, Lane::Share)
            .await
            .unwrap()
            .changed
    );
    assert_eq!(recovered.job_phase(id).unwrap(), Some(Phase::Complete));
    server.await.unwrap();
    let result = recovered
        .jobs()
        .unwrap()
        .pop()
        .unwrap()
        .receipt
        .unwrap()
        .result;
    assert_eq!(result["resultRef"]["versionId"], version.to_string());
    assert_eq!(result["current"]["shared"], false);
    assert_eq!(result["current"]["shareRevision"], 2);
}

#[tokio::test]
async fn history_select_replays_exactly_and_recovers_only_for_the_original_account() {
    use crate::operation_runner::{run_lane_pass, Lane};
    use serde_json::{json, Value};

    let fixture = Fixture::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (deployment, health) = history_test_server(&listener);
    let user = Uuid::new_v4().to_string();
    let queue = fixture.sign_in(deployment.clone(), &user, 1);
    let [id, entry, history_id] = std::array::from_fn(|_| Uuid::new_v4());
    queue
        .enqueue(
            id,
            Intent::SelectAvatarHistory {
                target: AvatarTarget::LibraryEntry {
                    entry_id: entry,
                    author_skill_id: None,
                    entry_revision: 7,
                },
                expected_revision: 2,
                history_id,
            },
        )
        .unwrap();

    let server = tokio::spawn(async move {
        let receipt_path = format!("/api/operations/avatar.history/{id}");
        let selection_path = format!("/api/skill-avatars/selection/entry/{entry}");
        let post_path = "/api/skill-avatars/selection/history";
        let current = json!({"avatarUrl":null,"avatarStatus":"ready","avatarSource":"generated",
            "selectionRevision":4,"restorePending":false});
        let expected_body = json!({"clientOperationId":id,"historyId":history_id,"expectedRevision":2,
            "target":{"kind":"entry","entryId":entry,"expectedRevision":7,"expectedAuthorSkillId":null}});
        for (method, path, response) in [
            ("POST", post_path, None),
            (
                "GET",
                receipt_path.as_str(),
                Some(("404 Not Found", json!({"code":"OPERATION_NOT_FOUND"}))),
            ),
            ("POST", post_path, None),
            (
                "GET",
                receipt_path.as_str(),
                Some((
                    "200 OK",
                    json!({"kind":"avatar.history","clientOperationId":id,
                "status":"completed","resultRef":{"targetId":entry,"outcome":"applied","revision":3}}),
                )),
            ),
            ("GET", selection_path.as_str(), Some(("200 OK", current))),
        ] {
            history_request(
                &listener,
                "GET",
                "/health",
                Value::Null,
                Some(("200 OK", health.clone())),
            )
            .await;
            let body = if method == "POST" {
                expected_body.clone()
            } else {
                Value::Null
            };
            history_request(&listener, method, path, body, response).await;
        }
    });

    assert!(
        run_lane_pass(&fixture.0, &queue.session, Lane::Avatar)
            .await
            .unwrap()
            .changed
    );
    assert_eq!(queue.job_phase(id).unwrap(), Some(Phase::Verify));
    let other = fixture.sign_in(deployment.clone(), &Uuid::new_v4().to_string(), 2);
    assert!(queue.jobs().is_err());
    assert!(
        !run_lane_pass(&fixture.0, &other.session, Lane::Avatar)
            .await
            .unwrap()
            .changed
    );
    let reopened = fixture.sign_in(deployment, &user, 3);
    for phase in [
        Phase::Pending,
        Phase::Verify,
        Phase::Project,
        Phase::Complete,
    ] {
        reopened
            .locked(|| {
                let mut record = reopened.required_record(id)?;
                record.job.next_attempt_at_ms = 0;
                reopened.write_record(&record)
            })
            .unwrap();
        assert!(
            run_lane_pass(&fixture.0, &reopened.session, Lane::Avatar)
                .await
                .unwrap()
                .changed
        );
        assert_eq!(reopened.job_phase(id).unwrap(), Some(phase));
    }
    server.await.unwrap();
    let result = reopened
        .jobs()
        .unwrap()
        .pop()
        .unwrap()
        .receipt
        .unwrap()
        .result;
    assert_eq!(result["resultRef"]["revision"], 3);
    assert_eq!(result["current"]["selectionRevision"], 4);
    assert_eq!(result["current"]["avatarUrl"], Value::Null);
}

#[tokio::test]
async fn history_select_never_falls_back_to_reset_on_old_selfhost_servers() {
    use crate::operation_runner::{run_lane_pass, Lane};
    use serde_json::{json, Value};

    for advertises_history in [false, true] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (deployment, mut health) = history_test_server(&listener);
        let fixture = Fixture::new();
        let queue = fixture.sign_in(deployment, &Uuid::new_v4().to_string(), 1);
        let [id, skill, history_id] = std::array::from_fn(|_| Uuid::new_v4());
        queue
            .enqueue(
                id,
                Intent::SelectAvatarHistory {
                    target: AvatarTarget::Author { skill_id: skill },
                    expected_revision: 0,
                    history_id,
                },
            )
            .unwrap();
        let server = tokio::spawn(async move {
            if !advertises_history {
                health["capabilities"] =
                    json!(["operations.receipts.v1", "skills.avatar-selection.v1"]);
            }
            history_request(
                &listener,
                "GET",
                "/health",
                Value::Null,
                Some(("200 OK", health)),
            )
            .await;
            if advertises_history {
                // The server reverted after reporting a newer capability set.
                history_request(
                    &listener,
                    "POST",
                    "/api/skill-avatars/selection/history",
                    json!({"clientOperationId":id,"historyId":history_id,"expectedRevision":0,
                        "target":{"kind":"author","skillId":skill}}),
                    Some(("404 Not Found", json!({}))),
                )
                .await;
            }
            assert!(
                tokio::time::timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err()
            );
        });
        assert!(
            run_lane_pass(&fixture.0, &queue.session, Lane::Avatar)
                .await
                .unwrap()
                .changed
        );
        assert_eq!(queue.job_phase(id).unwrap(), Some(Phase::NeedsAttention));
        server.await.unwrap();
    }
}

fn history_test_server(listener: &tokio::net::TcpListener) -> (Deployment, serde_json::Value) {
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let instance = crate::spaces::InstanceIdentity {
        id: Uuid::new_v4().to_string(),
        public_key: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([1; 32]),
    };
    let health = serde_json::json!({"profile":"selfhost","instance":instance,
        "capabilities":["operations.receipts.v1","skills.avatar-selection.v1","skills.avatar-history.v1"]});
    (
        Deployment::Selfhost {
            origin: origin.clone(),
            initial_origin: origin,
            instance,
        },
        health,
    )
}

async fn history_request(
    listener: &tokio::net::TcpListener,
    method: &str,
    path: &str,
    expected_body: serde_json::Value,
    response: Option<(&str, serde_json::Value)>,
) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let (socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut socket = BufReader::new(socket);
    let mut line = String::new();
    socket.read_line(&mut line).await.unwrap();
    assert!(line.starts_with(&format!("{method} {path} ")), "{line}");
    let mut body_size = 0;
    let mut authorized = false;
    loop {
        line.clear();
        assert_ne!(socket.read_line(&mut line).await.unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(size) = lower.strip_prefix("content-length:") {
            body_size = size.trim().parse().unwrap();
        }
        authorized |= lower.starts_with("authorization: bearer test-runtime-token");
    }
    assert_eq!(authorized, path != "/health");
    if expected_body.is_null() {
        assert_eq!(body_size, 0);
    } else {
        let mut body = vec![0; body_size];
        socket.read_exact(&mut body).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            expected_body
        );
    }
    if let Some((status, body)) = response {
        let body = body.to_string();
        socket.get_mut().write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
    }
}

#[tokio::test]
async fn strict_formal_preparation_recovers_a_lost_reply_without_a_second_write() {
    use crate::operation_runner::{run_lane_pass, Lane};
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let fixture = Fixture::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let instance = crate::spaces::InstanceIdentity {
        id: Uuid::new_v4().to_string(),
        public_key: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([1; 32]),
    };
    let deployment = Deployment::Selfhost {
        origin: origin.clone(),
        initial_origin: origin,
        instance: instance.clone(),
    };
    let user = Uuid::new_v4().to_string();
    let queue = fixture.sign_in(deployment.clone(), &user, 1);
    let [id, entry, skill, saved, version, team, membership] =
        std::array::from_fn(|_| Uuid::new_v4());
    let root = queue.workspace.join("skills/demo");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("SKILL.md"), "# Saved version A\n").unwrap();
    let token = frozen_version::freeze_for_outbox_test(&root, &queue.session, "demo", "1.0.0");
    queue
        .enqueue_frozen(
            id,
            Intent::PrepareVersion {
                local_skill_id: "demo".into(),
                version_label: "1.0.0".into(),
                target: VersionTarget::LibraryEntry {
                    entry_id: entry,
                    expected_revision: 3,
                    expected_author_skill_id: Some(skill),
                    share_preparation: None,
                },
            },
            &token,
        )
        .unwrap();
    let claim = queue.claim(id).unwrap().unwrap();
    let Some(Input::Frozen(frozen)) = claim.input.as_ref() else {
        panic!("missing snapshot")
    };
    let content_hash = frozen.package.content_hash.clone();
    let archived = "a".repeat(64); // Same content as the frozen snapshot, different ZIP hash.
    let checkpoint = PreparationCheckpoint {
        entry_id: entry,
        entry_revision: 3,
        skill_id: skill,
        version_receipt_id: saved,
        label: "1.0.0".into(),
        card_sha256: archived.clone(),
        readback_only: false,
    };
    queue.settle(&claim, Outcome::Prepared(checkpoint)).unwrap();
    let share = Uuid::new_v4();
    queue
        .enqueue(
            share,
            Intent::ShareVersion {
                source: ShareSource::Prepared {
                    operation_id: id,
                    expected_skill_id: Some(skill),
                    previous_share: None,
                },
                team_id: team,
                expected_share_revision: 7,
                membership_id: membership,
            },
        )
        .unwrap();
    assert!(queue.claim(share).unwrap().is_none());

    let server = tokio::spawn(async move {
        let mut committed = false;
        loop {
            let (socket, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let mut socket = BufReader::new(socket);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            let mut request = line.split_whitespace();
            let method = request.next().unwrap();
            let path = request.next().unwrap();
            let mut body_size = 0;
            loop {
                let mut header = String::new();
                if socket.read_line(&mut header).await.unwrap() == 0 || header == "\r\n" {
                    break;
                }
                if let Some(size) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                    body_size = size.trim().parse().unwrap();
                }
            }
            let mut body = vec![0; body_size];
            socket.read_exact(&mut body).await.unwrap();
            let revision = if committed { 4 } else { 3 };
            let response = if path == "/health" {
                json!({"profile":"selfhost","instance":instance,"capabilities":["skills.library-sync.v1","skills.version-policy.v1","library.prepare-receipt-version.v1"]})
            } else if path == "/api/library" {
                json!({"entries":[{"id":entry,"name":"demo","revision":revision,"authorSkillId":skill}]})
            } else if path == format!("/api/library/{entry}/receipts?limit=500") {
                json!({"entryId":entry,"entryRevision":revision,"versionPolicy":1,"versionHighWater":1000000,
                    "receipts":[{"receiptId":saved,"label":"1.0.0","cardSha256":archived,
                        "formalVersionId":committed.then_some(version),"formalLabel":committed.then_some("1.0.0")}]})
            } else if path == format!("/api/library/{entry}/prepare-receipt-version") {
                assert_eq!(method, "POST");
                assert!(!committed, "strict publication was repeated after a lost response");
                assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap(), json!({
                    "expectedRevision":3,"expectedAuthorSkillId":skill,"versionReceiptId":saved,"label":"1.0.0",
                    "cardSha256":archived,"contentHash":content_hash,"executablePaths":[],
                }));
                committed = true;
                continue; // Commit succeeded, but no response was delivered.
            } else if path == format!("/api/skills/{skill}/versions") {
                assert!(committed);
                json!([{"id":version,"version":"1.0.0","packageSha256":archived}])
            } else if path == format!("/api/cards/{archived}/meta") {
                assert!(committed);
                json!({"sha256":archived,"size":100,"contentHash":content_hash,"executablePaths":[]})
            } else {
                panic!("unexpected {method} {path}");
            }.to_string();
            assert_eq!(method, "GET");
            socket.get_mut().write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).as_bytes()).await.unwrap();
            if path.ends_with("/meta") {
                break;
            }
        }
    });
    let pass = run_lane_pass(&fixture.0, &queue.session, Lane::Preparation)
        .await
        .unwrap();
    assert!(pass.changed);
    assert_eq!(queue.job_phase(id).unwrap(), Some(Phase::Verify));
    assert!(queue.claim(share).unwrap().is_none());
    let reopened = fixture.sign_in(deployment, &user, 2);
    reopened
        .locked(|| {
            let mut record = reopened.required_record(id)?;
            record.job.next_attempt_at_ms = 0;
            reopened.write_record(&record)
        })
        .unwrap();
    let pass = run_lane_pass(&fixture.0, &reopened.session, Lane::Preparation)
        .await
        .unwrap();
    assert!(pass.changed);
    assert_eq!(reopened.job_phase(id).unwrap(), Some(Phase::Project));
    let claim = reopened.claim(share).unwrap().unwrap();
    assert_eq!(
        claim.dependency_receipt.unwrap().result["versionId"],
        version.to_string()
    );
    server.await.unwrap();
}
