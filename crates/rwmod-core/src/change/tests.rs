use super::*;
use std::fs;

fn project(files: &[(&str, &str)]) -> ProjectIndex {
    let dir = std::env::temp_dir().join(format!("rwmod-guard-{}", Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    crate::initialize_project_config(&dir, Some("guards")).unwrap();
    for (name, content) in files {
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
    scan_project(&dir, ScanOptions::default()).unwrap()
}

#[test]
fn create_unit_never_replaces_a_file_outside_the_snapshot() {
    let index = project(&[("image.png", "asset"), ("notes.log", "notes")]);
    let create = |path: &str| ChangeOperation::CreateUnit {
        path: path.into(),
        unit_name: "new".into(),
        template_path: None,
        properties: BTreeMap::new(),
    };
    let overlay = simulate_operations(&index, &[create("new.ini")]).unwrap();
    let path = index.root.join("new.ini");
    fs::write(&path, "external").unwrap();
    for name in [
        "image.png",
        "notes.log",
        "new.ini",
        "ignored.txt",
        "node_modules/test.ini",
    ] {
        assert!(
            simulate_operations(&index, &[create(name)]).is_err(),
            "{name}"
        );
    }
    let mut manifest = HistoryManifest::new(&index, "change", "创建单位".into());
    let expected = HashMap::from([("new.ini".to_string(), None)]);
    assert!(run_transaction(&index, &overlay, &expected, "", &mut manifest).is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), "external");
    fs::remove_dir_all(index.root).unwrap();
}

#[test]
fn create_unit_copies_template_and_edits_effective_fields() {
    let raw =
        "\u{feff}# 模板\r\n[core]\r\nname=old\r\nmaxHp:5\r\nmaxHp:9\r\n[graphics]\r\nimage:x.png";
    let index = project(&[("unit.template", raw)]);
    let create = |template: &str| ChangeOperation::CreateUnit {
        path: "new.ini".into(),
        unit_name: "hero".into(),
        template_path: Some(template.into()),
        properties: BTreeMap::from([
            ("maxHp".into(), "12".into()),
            ("graphics.image".into(), "y.png".into()),
        ]),
    };
    let overlay = simulate_operations(&index, &[create("unit.template")]).unwrap();
    let expected = raw
        .replace("old", "hero")
        .replace(":9", ":12")
        .replace("x.png", "y.png");
    assert_eq!(overlay["new.ini"].as_deref(), Some(expected.as_bytes()));
    assert!(simulate_operations(&index, &[create("absent.template")]).is_err());
    for (key, value) in [("name", "other"), ("x:y", "3"), ("foo", "3\n[core]")] {
        assert!(
            create_unit_source(b"", "hero", &BTreeMap::from([(key.into(), value.into())])).is_err()
        );
    }
    assert!(create_unit_source(b"", "hero\nmass:3", &BTreeMap::new()).is_err());
    fs::remove_dir_all(index.root).unwrap();
}

#[test]
fn directory_templates_require_authorization_for_implicit_changes() {
    let index = project(&[
        ("all-units.template", "[core]\nmass:1\n"),
        ("units/all-units.template", "[core]\nmass:2\n"),
        ("units/test.ini", "[core]\nname:test\n"),
    ]);
    let write = |path: &str| ChangeOperation::WriteTemplate {
        path: path.into(),
        content: "[core]\nmass:3\n".into(),
    };
    let auth = BTreeMap::from([("explicitActions".into(), json!(["globalTemplate"]))]);
    for op in [
        write(r"other\ALL-UNITS.template"),
        write("all-units.template"),
        ChangeOperation::ReplaceConfigFile {
            path: "next/all-units.template".into(),
            expected_hash: None,
            content: Some("[core]\nmass:3\n".into()),
        },
        ChangeOperation::DeleteConfigFile {
            path: "units/all-units.template".into(),
            expected_hash: sha256_str("[core]\nmass:2\n"),
        },
    ] {
        let ops = [op];
        let error = simulate_operations(&index, &ops).unwrap_err();
        assert!(error.to_string().contains("globalTemplate"));
        simulate_operations_with_context(&index, &ops, &auth, None).unwrap();
    }
    simulate_operations(&index, &[write("units/all-units.template")]).unwrap();
    fs::remove_dir_all(index.root).unwrap();
}

#[test]
fn section_names_cannot_open_multiline_blocks() {
    let doc = parse_rwmod(b"[core]\nname:A\n");
    let input: rwmod_schema::SectionInput =
        serde_json::from_value(json!({"section":"foo\"\"\""})).unwrap();
    assert!(create_section_edit(&doc, &input).is_err());
}

#[test]
fn comment_requires_a_positive_occurrence_and_single_line_text() {
    let index = project(&[("base.template", "[core]\r\n\r\n[core]\r\n")]);
    let insert = |before: &str, value: &str, occurrence| ChangeOperation::InsertComment {
        path: "base.template".into(),
        before_text: before.into(),
        comment: value.into(),
        occurrence,
    };
    for op in [
        insert("[core]", "说明", 0),
        insert("", "说明", 1),
        insert("[core]", "", 1),
        insert("[core]", "说明\nmass:3", 1),
        insert("[core]", "说明\r", 1),
        insert("[core]", "说\0明", 1),
    ] {
        assert!(simulate_operations(&index, &[op]).is_err());
    }
    let overlay = simulate_operations(&index, &[insert("[core]", "说明", 2)]).unwrap();
    assert_eq!(
        overlay["base.template"].as_deref(),
        Some("[core]\r\n\r\n# 说明\r\n[core]\r\n".as_bytes())
    );
    fs::remove_dir_all(index.root).unwrap();
}

#[test]
fn permanent_write_requires_a_net_edit_at_plan_and_apply() {
    let index = project(&[("base.template", "[core]\nmass:1\n")]);
    let write = |n| ChangeOperation::WriteTemplate {
        path: "base.template".into(),
        content: format!("[core]\nmass:{n}\n"),
    };
    let enable = ChangeOperation::EnableWritePermission;
    for ops in [
        vec![enable.clone()],
        vec![enable.clone(), write(2), write(1)],
    ] {
        let error = prepare_change_plan(&index, "检查长期权限", ops, BTreeMap::new()).unwrap_err();
        assert!(error.to_string().contains("实际编辑"));
    }
    let mut plan =
        prepare_change_plan(&index, "修改模板", vec![enable, write(2)], BTreeMap::new()).unwrap();
    plan.operations.pop();
    plan.plan_hash = compute_change_plan_hash(&plan).unwrap();
    let error = apply_change_plan(&index.root, &plan, Some(&plan.plan_hash)).unwrap_err();
    assert!(error.to_string().contains("实际编辑"));
    let current = load_project_config(&index.root, LoadProjectConfigOptions::default()).unwrap();
    assert!(!current.config.permissions.write);
    fs::remove_dir_all(index.root).unwrap();
}
