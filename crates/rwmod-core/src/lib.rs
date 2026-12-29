//! RWMod 项目扫描、有效继承解析、静态诊断、受控变更与仿真协议核心。

pub mod action_catalog;
pub mod analysis;
pub mod asset_visual;
pub mod change;
pub mod config;
pub mod diagnostics;
pub mod effective;
pub mod error;
pub mod pack;
pub mod paths;
pub mod project_diff;
pub mod project_query;
mod project_write;
pub mod scan;
pub mod simulator;
pub mod static_advice;
pub mod tutorial_risks;
pub mod types;

pub use action_catalog::*;
pub use analysis::*;
pub use asset_visual::*;
pub use change::*;
pub use config::*;
pub use diagnostics::*;
pub use effective::*;
pub use error::*;
pub use pack::*;
pub use paths::*;
pub use project_diff::*;
pub use project_query::*;
pub use scan::*;
pub use simulator::*;
pub use static_advice::*;
pub use tutorial_risks::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use super::*;
    use rwmod_schema::ChangeOperation;
    use std::collections::BTreeMap;

    #[test]
    fn audit_project_queries() {
        let dir = std::env::temp_dir().join(format!("rwmod-query-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        initialize_project_config(&dir, Some("audit")).unwrap();
        for name in ["a.png", "b.png", "c.png"] {
            std::fs::write(dir.join(name), b"png").unwrap();
        }
        std::fs::write(
            dir.join("a.ini"),
            "[core]\nname: u\n[graphics]\nimage: a.png\n",
        )
        .unwrap();
        let idx = scan_project(&dir, ScanOptions::default()).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        let assets = query_assets(
            &idx,
            AssetQuery {
                duplicates: true,
                query: Some("b.png".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(assets["total"], 1);
        let group = &assets["items"][0];
        assert_eq!(group["duplicateBytes"], 6);
        assert_eq!(
            group["files"][0],
            serde_json::json!({"path": "a.png", "referenceCount": 1})
        );
        assert_eq!(group["files"][1]["referenceCount"], 0);
        let summary = query_diagnostics(
            &idx,
            DiagnosticQuery {
                summary: true,
                code: Some("RWMOD_ASSET_ORPHAN".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(summary["items"][0]["sourceCount"], 2);
        assert_eq!(summary["items"][0]["count"], 2);
        assert!(query_assets(
            &idx,
            AssetQuery {
                prefix: Some("../".into()),
                ..Default::default()
            }
        )
        .is_err());
    }

    #[test]
    fn create_section_preserves_anchor_and_is_repeatable() {
        let json = serde_json::json!({
            "kind":"createSection","path":"unit.ini","section":"action_甲","before":"action_乙",
            "properties":[{"key":"addEnergy","value":"3"}]
        });
        let op:ChangeOperation=serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&op).unwrap(),json);
        let ChangeOperation::CreateSection {input,..} = op else {panic!()};
        let doc=rwmod_parser::parse_rwmod("\u{feff}[core]\r\nname:A\r\n# 说明\r\n[action_乙]".as_bytes());
        let edit=create_section_edit(&doc,&input).unwrap().unwrap();
        let after=rwmod_parser::render_document(&doc,&[edit]).unwrap();
        assert_eq!(after,"\u{feff}[core]\r\nname:A\r\n\r\n[action_甲]\r\naddEnergy:3\r\n\r\n# 说明\r\n[action_乙]".as_bytes());
        assert!(create_section_edit(&rwmod_parser::parse_rwmod(&after),&input).unwrap().is_none());
    }

    #[test]
    fn scan_effective_and_change_plan_roundtrip() {
        let dir = std::env::temp_dir().join(format!("rwmod-core-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("units")).unwrap();
        let _ = initialize_project_config(&dir, Some("rust-demo")).unwrap();
        std::fs::write(
            dir.join("base.template"),
            "[core]\n@global baseHp: 200\nmaxHp: ${baseHp * 2}\nmass: 100\nprice: 500\nradius: 15\n[graphics]\nimage: AUTO\n[movement]\nmovementType: LAND\n[attack]\ncanAttack: false\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("units/tank.ini"),
            "[core]\nname: rustTank\ncopyFrom: ROOT:base.template\n",
        )
        .unwrap();

        let idx = scan_project(&dir, ScanOptions::default()).unwrap();
        assert_eq!(idx.config_files.len(), 2);
        let eff_idx = EffectiveIndex {
            config: &idx.config,
            config_files: &idx.config_files,
            references: &idx.references,
        };
        let lookups = EffectiveLookups::build(&eff_idx);
        let eff = resolve_effective(&eff_idx, &lookups, "units/tank.ini", Some("core")).unwrap();
        let max_hp = eff
            .properties
            .iter()
            .find(|p| p.key == "maxHp")
            .expect("inherited maxHp");
        assert_eq!(max_hp.value, "400");

        let plan = prepare_change_plan(
            &idx,
            "提升生命值",
            vec![ChangeOperation::SetProperty {
                path: "units/tank.ini".to_string(),
                section: "core".to_string(),
                key: "maxHp".to_string(),
                value: "600".to_string(),
                section_occurrence: None,
                occurrence: 1,
            }],
            BTreeMap::new(),
        )
        .unwrap();

        let applied = apply_change_plan(&dir, &plan, Some(&plan.plan_hash)).unwrap();
        assert!(applied.applied);
        assert!(!applied.rolled_back);

        let updated = std::fs::read_to_string(dir.join("units/tank.ini")).unwrap();
        assert!(updated.contains("maxHp:600"));

        // 测试 action-catalog、project-diff、insertComment、alignBuildingFootprint、extractSections、renameEntity、inspectChangePlan
        std::fs::write(
            dir.join("units/factory.ini"),
            "[core]\nname: factory\nmass: 500\nmaxHp: 800\nprice: 1000\nradius: 25\nfootprint: 0,0,1,1\n[graphics]\nimage: AUTO\n[movement]\nmovementType: NONE\n[attack]\ncanAttack: false\n[canBuild_1]\nname: rustTank\n[action_boost]\ntext: 加速\nautoTrigger: true\nautoTriggerCheckRate: everyFrame\n",
        )
        .unwrap();
        let idx2 = scan_project(&dir, ScanOptions::default()).unwrap();
        let actions = query_project_unit_actions(
            &idx2,
            &ProjectUnitActionsQuery {
                path: Some("units/factory.ini".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(actions.actions.len(), 2);
        assert_eq!(actions.buildable_units.len(), 1);
        assert_eq!(actions.buildable_units[0].target, "rustTank");

        let timing = query_project_action_timing(
            &idx2,
            &ProjectUnitActionsQuery {
                path: Some("units/factory.ini".to_string()),
                ..Default::default()
            },
            None,
            10,
            0,
        )
        .unwrap();
        assert_eq!(timing["timing"]["count"], 1);

        // 静态建议应检测到高频 autoTrigger
        assert!(idx2
            .diagnostics
            .iter()
            .any(|d| d.code == "RWMOD_HIGH_FREQUENCY_AUTO_TRIGGER"));

        // 测试 alignBuildingFootprint + insertComment + inspect_change_plan
        let plan2 = prepare_change_plan(
            &idx2,
            "对齐建筑占地并插入注释",
            vec![
                ChangeOperation::AlignBuildingFootprint {
                    path: "units/factory.ini".to_string(),
                },
                ChangeOperation::InsertComment {
                    path: "units/factory.ini".to_string(),
                    before_text: "[action_boost]".to_string(),
                    comment: "自动加速行动".to_string(),
                    occurrence: 1,
                },
            ],
            BTreeMap::new(),
        )
        .unwrap();
        let inspected = inspect_change_plan(&idx2, &plan2, None, None).unwrap();
        assert_eq!(inspected["changedPaths"].as_array().unwrap().len(), 1);
        let applied2 = apply_change_plan(&dir, &plan2, Some(&plan2.plan_hash)).unwrap();
        assert!(applied2.applied);
        let factory_txt = std::fs::read_to_string(dir.join("units/factory.ini")).unwrap();
        assert!(factory_txt.contains("# 自动加速行动"));

        // 测试 project diff
        let idx3 = scan_project(&dir, ScanOptions::default()).unwrap();
        let diff = diff_project_indexes(&idx2, &idx3).unwrap();
        assert!(diff.changed);
        assert!(!diff.files.is_empty());

        // 测试 extractSections
        let plan3 = prepare_change_plan(
            &idx3,
            "提取行动节到模板",
            vec![ChangeOperation::ExtractSections {
                path: "units/factory.ini".to_string(),
                target_path: "units/boost.template".to_string(),
                owner_path: None,
                sections: vec!["action_boost".to_string()],
                header_comment: Some("提取的加速模板".to_string()),
            }],
            BTreeMap::new(),
        )
        .unwrap();
        let applied3 = apply_change_plan(&dir, &plan3, Some(&plan3.plan_hash)).unwrap();
        assert!(applied3.applied);
        assert!(dir.join("units/boost.template").is_file());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
