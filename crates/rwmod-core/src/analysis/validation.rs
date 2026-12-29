//! 按最终消费单位校验属性，诊断锚点保留在原始声明上。
use super::*;

fn registers_action(p: &EffectiveProperty) -> bool {
    if p.value.is_empty()
        || p.value.eq_ignore_ascii_case("IGNORE")
        || p.value.eq_ignore_ascii_case("NONE")
    {
        return false;
    }
    match p.key.as_str() {
        "isVisible"
        | "addEnergy"
        | "convertTo"
        | "whenBuilding_temporarilyConvertTo"
        | "fireTurretXAtGround"
        | "alsoTriggerAction"
        | "alsoQueueAction"
        | "spawnEffects"
        | "spawnEffectsOnQueue"
        | "playSoundAtUnit"
        | "playSoundGlobally"
        | "playSoundToPlayer"
        | "playSoundToPlayerOnQueue"
        | "spawnUnits"
        | "setUnitMemory"
        | "addResourcesWithLogic" => true,
        "addResources" | "addResourcesScaledByAIHandicaps" => {
            static RESOURCE: OnceLock<Regex> = OnceLock::new();
            RESOURCE
                .get_or_init(|| Regex::new(r"[:=]\s*[-+]?[0-9]*[1-9]").unwrap())
                .is_match(&p.value)
        }
        _ => false,
    }
}

pub(super) fn action_names(
    project: &str,
    eff: &EffectiveResult,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let mut registered = HashMap::new();
    for p in &eff.properties {
        if !p.key.starts_with('@')
            && (p.section.starts_with("action_") || p.section.starts_with("hiddenAction_"))
        {
            *registered.entry(p.section.as_str()).or_insert(false) |= registers_action(p);
        }
    }
    let mut seen = HashMap::<String, (&crate::types::EffectiveSectionDef, bool)>::new();
    // 引擎先注册普通行动，再注册隐藏行动，保留首次实际注册的定义。
    for prefix in ["action_", "hiddenAction_"] {
        for section in &eff.sections {
            let Some(name) = section.name.strip_prefix(prefix).filter(|n| !n.is_empty()) else {
                continue;
            };
            let Some(&active) = registered.get(section.name.as_str()) else {
                continue;
            };
            let id = name.to_lowercase();
            if let Some(&(prior, fatal)) = seen.get(&id) {
                let (severity, message) = if fatal {
                    (DiagnosticSeverity::Error, "原版拒绝重名行动")
                } else {
                    (
                        DiagnosticSeverity::Warning,
                        "存在重名行动，需确认前一行动实际注册",
                    )
                };
                let mut d = DiagnosticInput::new(
                    project,
                    "RWMOD_DUPLICATE_ACTION_NAME",
                    DiagnosticCategory::Syntax,
                    severity,
                    format!("{message}：{name}"),
                );
                d.engine_fatal = fatal;
                d.path = Some(section.path.clone());
                d.range = Some(section.range);
                d.details = BTreeMap::from([
                    ("consumerPath".into(), json!(eff.path)),
                    ("section".into(), json!(section.name)),
                    ("target".into(), json!(name)),
                    ("previousPath".into(), json!(prior.path)),
                    ("previousSection".into(), json!(prior.name)),
                    ("previousRange".into(), json!(prior.range)),
                ]);
                diagnostics.push(create_diagnostic(d));
                if fatal {
                    continue;
                }
            }
            seen.insert(id, (section, active || prefix == "hiddenAction_"));
        }
    }
}

fn balanced(value: &str) -> bool {
    let mut depth = 0;
    let mut quote = None;
    let mut escaped = false;
    for c in value.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if let Some(q) = quote {
            if c == '\\' {
                escaped = true;
            }
            if q == c {
                quote = None;
            }
        } else {
            match c {
                '"' | '\'' => quote = Some(c),
                '(' => depth += 1,
                ')' if depth == 0 => return false,
                ')' => depth -= 1,
                _ => (),
            }
        }
    }
    depth == 0 && quote.is_none()
}

struct Checks<'a> {
    project: &'a str,
    path: &'a str,
    diagnostics: &'a mut Vec<Diagnostic>,
}

impl Checks<'_> {
    fn report(
        &mut self,
        code: &str,
        message: String,
        anchor: Option<&EffectiveProperty>,
        details: Value,
    ) {
        let category = match code {
            "RWMOD_TYPE_INTEGER" | "RWMOD_TYPE_NUMBER" | "RWMOD_TYPE_BOOLEAN"
            | "RWMOD_VALUE_ENUM" | "RWMOD_VALUE_RANGE" => DiagnosticCategory::Type,
            _ => DiagnosticCategory::Syntax,
        };
        let mut d = DiagnosticInput::new(
            self.project,
            code,
            category,
            DiagnosticSeverity::Error,
            message,
        );
        d.engine_fatal = true;
        d.path = Some(anchor.map_or(self.path, |p| &p.source_path).to_owned());
        d.details.insert("consumerPath".into(), json!(self.path));
        if let Some(p) = anchor {
            d.range = Some(p.range);
            d.details.insert("section".into(), json!(p.section));
            d.details.insert("key".into(), json!(p.key));
        }
        if let Value::Object(extra) = details {
            d.details.extend(extra);
        }
        self.diagnostics.push(create_diagnostic(d));
    }

    fn property(&mut self, p: &EffectiveProperty, section: &str, key: &str) {
        let v = p.value.as_str();
        if v == "IGNORE"
            || v.contains("${")
            || p.section.starts_with("comment_")
            || p.section.starts_with("template_")
        {
            return;
        }
        let lower = v.to_ascii_lowercase();
        let logic = matches!(
            key,
            "canattackflyingunits"
                | "canattacklandunits"
                | "canattackunderwaterunits"
                | "isvisible"
        );
        let mut issue = |code: &str, msg: String, details| self.report(code, msg, Some(p), details);
        if (logic || STRICT_BOOLEAN_KEYS.contains(&key))
            && !matches!(lower.as_str(), "true" | "false" | "0" | "1")
            && !(logic && lower.starts_with("if "))
        {
            issue(
                "RWMOD_TYPE_BOOLEAN",
                format!(
                    "{} 需要布尔值{}",
                    p.key,
                    if logic { "或 LogicBoolean" } else { "" }
                ),
                Value::Null,
            );
        }
        static NUMBER: OnceLock<Regex> = OnceLock::new();
        let numeric =
            NUMBER.get_or_init(|| Regex::new(r"^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$").unwrap());
        if INTEGER_KEYS.contains(&key) {
            let n = v.strip_prefix(['+', '-']).unwrap_or(v);
            if n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit()) {
                issue(
                    "RWMOD_TYPE_INTEGER",
                    format!("{} 需要整数", p.key),
                    Value::Null,
                );
            }
        } else if NUMBER_KEYS.contains(&key)
            && !numeric.is_match(v.strip_suffix(['s', 'S']).unwrap_or(v))
        {
            issue(
                "RWMOD_TYPE_NUMBER",
                format!(
                    "{} 需要数字{}",
                    p.key,
                    if key == "buildspeed" { "或秒值" } else { "" }
                ),
                Value::Null,
            );
        }

        let allowed: &[&str] = match (section, key) {
            ("movement", "movementtype") => &[
                "NONE",
                "LAND",
                "BUILDING",
                "AIR",
                "WATER",
                "HOVER",
                "OVER_CLIFF",
                "OVER_CLIFF_WATER",
            ],
            ("movement", "landonground") => &["true", "false", "onlyIdle"],
            ("graphics", "teamcoloringmode") => &["pureGreen", "hueAdd", "hueShift", "disabled"],
            ("graphics", "drawlayer") => &[
                "experimentals",
                "underwater",
                "bottom",
                "ground",
                "ground2",
                "air",
                "top",
                "wreaks",
            ],
            (s, "onactions") if s.starts_with("animation_") => &[
                "move",
                "attack",
                "idle",
                "underConstruction",
                "underConstructionWithLinkedBuiltTime",
                "queuedUnits",
                "repair",
                "reclaim",
                "created",
            ],
            _ => &[],
        };
        if !allowed.is_empty() {
            let mut details = json!({"allowedValues":allowed});
            let invalid = if key == "onactions" {
                let bad: Vec<_> = v
                    .split(',')
                    .map(str::trim)
                    .filter(|v| !allowed.contains(v))
                    .collect();
                details["invalidValues"] = json!(bad);
                !bad.is_empty()
            } else if key == "drawlayer" {
                !allowed.contains(&v)
            } else {
                !allowed.iter().any(|a| a.eq_ignore_ascii_case(v))
            };
            if invalid {
                issue(
                    "RWMOD_VALUE_ENUM",
                    format!("{} 的合法值为：{}", p.key, allowed.join("、")),
                    details,
                );
            }
        }
        let range = match (section, key) {
            ("core", "strictlevel") => Some((0, Some(1))),
            ("graphics", "total_frames") => Some((1, None)),
            ("core", "techlevel") => Some((1, Some(3))),
            ("core", "generation_delay" | "maxtransportingunits")
            | ("movement", "moveyaxisscaling") => Some((0, None)),
            ("ai", "ai_upgradepriority") => Some((0, Some(1))),
            _ => None,
        };
        if let Some((min, max)) = range.filter(|_| numeric.is_match(v)) {
            let n = v.parse::<f64>().unwrap();
            let exclusive = key == "moveyaxisscaling";
            let sentinel = key == "ai_upgradepriority";
            if !(sentinel && n == -1.)
                && (n < min as f64 || exclusive && n == 0. || max.is_some_and(|m| n > m as f64))
            {
                let mut details = json!({"min":min});
                let mut message = format!(
                    "{} 必须满足 {}{}",
                    p.key,
                    if exclusive { ">" } else { ">=" },
                    min
                );
                if exclusive {
                    details["minExclusive"] = json!(true);
                }
                if let Some(m) = max {
                    details["max"] = json!(m);
                    message += &format!(" 且 <={m}");
                }
                if sentinel {
                    details["alsoAllow"] = json!([-1]);
                    message += "，或 -1";
                }
                issue("RWMOD_VALUE_RANGE", message, details);
            }
        }
        if section == "core" && key == "name" && (v == "self" || v.starts_with("self.")) {
            issue(
                "RWMOD_RESERVED_UNIT_NAME",
                "[core] name 不能是 self 或以 self. 开头".into(),
                Value::Null,
            );
        }
        if !is_prose_key(key)
            && (lower.starts_with("if ") || lower.contains("self.") || lower.contains("memory."))
            && !balanced(v)
        {
            issue(
                "RWMOD_LOGIC_BOOLEAN_UNBALANCED",
                format!("{} 的 LogicBoolean 括号或引号不匹配", p.key),
                Value::Null,
            );
        }
    }
}

pub(super) fn validate(
    config: &ProjectConfig,
    eff: &EffectiveResult,
    props: &HashMap<(String, String), &EffectiveProperty>,
    stable: bool,
    diagnostics: &mut Vec<Diagnostic>,
) {
    let mut checks = Checks {
        project: &config.project_id,
        path: &eff.path,
        diagnostics,
    };
    for p in &eff.properties {
        checks.property(p, &p.section.to_lowercase(), &p.key.to_lowercase());
    }
    if !stable {
        return;
    }
    let get = |s: &str, k: &str| {
        props
            .get(&(s.to_lowercase(), k.to_lowercase()))
            .copied()
            .filter(|p| !p.value.is_empty() && p.value != "IGNORE")
    };
    let yes = |s: &str, k: &str| {
        get(s, k).is_some_and(|p| p.value == "1" || p.value.eq_ignore_ascii_case("true"))
    };
    let number = |s: &str, k: &str| get(s, k).and_then(|p| p.value.parse::<f64>().ok());
    let image = |s: &str, k: &str| get(s, k).is_some_and(|p| !p.value.eq_ignore_ascii_case("none"));

    let mut memory = HashSet::new();
    if let Some(p) = get("core", "defineUnitMemory") {
        memory.extend(
            parse_memory_declarations(&p.value)
                .into_iter()
                .map(|s| s.to_lowercase()),
        );
    }
    for p in &eff.properties {
        if let Some(cap) = memory_key_re().captures(p.key.trim()) {
            if memory_ident_re().is_match(&cap[1]) {
                memory.insert(cap[1].to_lowercase());
            }
        }
    }
    static COMPOUND: OnceLock<Regex> = OnceLock::new();
    let operator = COMPOUND.get_or_init(|| {
        Regex::new(r"^\s*[\p{L}_][\p{L}\p{N}_]*(?:\s*\[[^\]]+\])?\s*([+\-*/%]=)").unwrap()
    });
    let mut missing = BTreeMap::new();
    for p in &eff.properties {
        if is_prose_key(&p.key) && !p.value.contains("%{") {
            continue;
        }
        for cap in memory_read_re().captures_iter(&p.value) {
            let name = cap[1].to_lowercase();
            if !memory.contains(&name) {
                missing.insert(name, p);
            }
        }
        let k = p.key.to_lowercase();
        if k == "updateunitmemory" || k.starts_with("setunitmemory") {
            for (_, part) in split_top_level(&p.value, ",") {
                if let Some(c) = operator.captures(&part) {
                    checks.report(
                        "RWMOD_MEMORY_ASSIGNMENT_OPERATOR",
                        format!("{} 只支持 = 赋值；请在右侧表达式中完成运算", p.key),
                        Some(p),
                        json!({"operator":&c[1]}),
                    );
                }
                if let Some(c) = memory_write_lhs_re().captures(&part) {
                    let name = c[1].to_lowercase();
                    if !memory.contains(&name) {
                        missing.insert(name, p);
                    }
                }
            }
        }
    }
    for (name, p) in missing {
        checks.report(
            "RWMOD_EFFECTIVE_MEMORY_UNDECLARED",
            format!("最终继承结果未声明 Memory：{name}"),
            Some(p),
            json!({"memoryName":name}),
        );
    }
    if let Some(p) = eff.properties.iter().find(|p| {
        matches!(
            p.section.to_ascii_lowercase().as_str(),
            "resource_credits" | "global_resource_credits"
        )
    }) {
        let mut d = DiagnosticInput::new(
            &config.project_id,
            "RWMOD_RESOURCE_BUILTIN_COLLISION",
            DiagnosticCategory::Compatibility,
            DiagnosticSeverity::Warning,
            "自定义 credits 与原版队伍资金重名；请改用独立资源名",
        );
        d.path = Some(eff.path.clone());
        d.range = (p.source_path == eff.path).then_some(p.range);
        d.details.insert("resourceName".into(), json!("credits"));
        d.details.insert("section".into(), json!(p.section));
        checks.diagnostics.push(create_diagnostic(d));
    }
    let sections: HashSet<_> = eff
        .properties
        .iter()
        .filter(|p| !p.key.starts_with('@'))
        .map(|p| p.section.to_lowercase())
        .collect();
    for section in &sections {
        let s = section.as_str();
        let kind = s.split_once('_').map_or(s, |(kind, _)| kind);
        let has = |k: &str| get(s, k).is_some();
        let on = |k: &str| yes(s, k);
        if kind == "projectile" && on("lightingEffect") && on("targetGround") {
            checks.report(
                "RWMOD_PROPERTY_CONFLICT",
                format!("[{s}] lightingEffect:true 不能与 targetGround:true 同时使用"),
                get(s, "lightingEffect"),
                json!({"properties":["lightingEffect","targetGround"]}),
            );
        }
        if s.contains('_') && has("@copyFromSection") {
            continue;
        }
        let required: &[&str] = match kind {
            "projectile" => &["life"],
            "turret" | "attachment" | "leg" | "arm" => &["x", "y"],
            _ => &[],
        };
        if s.contains('_') {
            for key in required {
                if !has(key) {
                    checks.report(
                        "RWMOD_REQUIRED_SECTION_PROPERTY",
                        format!("原版 1.15 要求 [{s}] 定义 {key}"),
                        None,
                        json!({"section":s,"key":key}),
                    );
                }
            }
        }
        if kind == "projectile" && !has("directDamage") && !has("areaDamage") {
            checks.report(
                "RWMOD_REQUIRED_SECTION_PROPERTY",
                format!("原版 1.15 要求 [{s}] 定义 directDamage 或 areaDamage"),
                None,
                json!({"section":s,"anyOf":["directDamage","areaDamage"]}),
            );
        }
        if kind == "turret" && has("shootDelay") {
            checks.report(
                "RWMOD_PROPERTY_WRONG_SECTION",
                format!("[{s}] 不读取 shootDelay；炮塔射击间隔请使用 delay"),
                get(s, "shootDelay"),
                json!({"property":"shootDelay","replacement":"delay"}),
            );
        }
        if s == "attack" && on("canAttack") {
            for key in [
                "canAttackFlyingUnits",
                "canAttackLandUnits",
                "canAttackUnderwaterUnits",
            ] {
                if !has(key) {
                    checks.report(
                        "RWMOD_REQUIRED_ATTACK_TARGET",
                        format!("当 [attack] canAttack:true 时必须定义 {key}"),
                        get(s, "canAttack"),
                        json!({"requiredKey":key}),
                    );
                }
            }
        }
        let mut depends = |key: &str, required: &str, invalid: bool| {
            if invalid {
                checks.report(
                    "RWMOD_REQUIRED_DEPENDENCY",
                    match key {
                        "instantReuseLast_alsoChangeTurretAim"
                        | "redirectDamageToParent_shieldOnly" => {
                            format!("[{s}] {key}:true 要求 {required}:true")
                        }
                        "slave" => format!("[{s}] slave:true 要求定义 attachedTo"),
                        "altProjectile" => {
                            format!("[{s}] altProjectile 要求定义 altProjectileCondition")
                        }
                        "scaleTurretImagesTo" => {
                            "[graphics] scaleTurretImagesTo>0 时必须定义 image_turret".into()
                        }
                        "meleeEngangementDistance" => {
                            "[attack] meleeEngangementDistance 只能与 isMelee:true 一起使用".into()
                        }
                        _ => format!("[{s}] {key} 要求同时定义 {required}"),
                    },
                    get(s, key),
                    json!({"requiredKey":required}),
                );
            }
        };
        match kind {
            "projectile" => {
                for k in ["beamImageStart", "beamImageEnd"] {
                    depends(k, "beamImage", image(s, k) && !image(s, "beamImage"));
                }
                depends(
                    "instantReuseLast_alsoChangeTurretAim",
                    "instantReuseLast",
                    on("instantReuseLast_alsoChangeTurretAim") && !on("instantReuseLast"),
                );
            }
            "turret" => {
                depends("slave", "attachedTo", on("slave") && !has("attachedTo"));
                depends(
                    "altProjectile",
                    "altProjectileCondition",
                    has("altProjectile") && !has("altProjectileCondition"),
                );
            }
            "attachment" => depends(
                "redirectDamageToParent_shieldOnly",
                "redirectDamageToParent",
                on("redirectDamageToParent_shieldOnly") && !on("redirectDamageToParent"),
            ),
            "attack" => depends(
                "meleeEngangementDistance",
                "isMelee",
                has("meleeEngangementDistance") && !on("isMelee"),
            ),
            "graphics" => depends(
                "scaleTurretImagesTo",
                "image_turret",
                number(s, "scaleTurretImagesTo").unwrap_or(-1.) > 0. && !image(s, "image_turret"),
            ),
            _ => (),
        }
        let mut conflict = |a: &str, b: &str, invalid: bool| {
            if invalid {
                checks.report(
                    "RWMOD_PROPERTY_CONFLICT",
                    match (a,b) {
                        ("switchPriceWithStreamingCost","streamingCost") => "[core] switchPriceWithStreamingCost:true 时不能同时定义 streamingCost".into(),
                        ("switchPriceWithStreamingCost",_) => "[core] switchPriceWithStreamingCost:true 时 resourceRate 必须为 0 或省略".into(),
                        ("ignoreMoveOrders",_) => "[movement] ignoreMoveOrders:true 要求 moveSpeed:0".into(),
                        ("canShoot"|"barrelY"|"teamColoringMode",_) => format!("[{s}] {a} 与 {b} 不能同时定义"),
                        _ => format!("[{s}] {a} 与 {b} 不能同时为 true"),
                    },
                    get(s, a),
                    json!({"properties":[a,b]}),
                );
            }
        };
        match kind {
            "turret" => {
                conflict("canShoot", "canAttack", has("canShoot") && has("canAttack"));
                conflict("barrelY", "size", has("barrelY") && has("size"));
            }
            "leg" | "arm" => conflict(
                "drawUnderAllUnits",
                "drawOverBody",
                on("drawUnderAllUnits") && on("drawOverBody"),
            ),
            "attachment" => {
                conflict(
                    "lockRotation",
                    "resetRotationWhenNotAttacking",
                    on("lockRotation") && on("resetRotationWhenNotAttacking"),
                );
                conflict(
                    "setDrawLayerOnTop",
                    "setDrawLayerOnBottom",
                    on("setDrawLayerOnTop") && on("setDrawLayerOnBottom"),
                );
            }
            "graphics" => conflict(
                "teamColoringMode",
                "teamColorsUseHue",
                has("teamColoringMode") && has("teamColorsUseHue"),
            ),
            "core" if on("switchPriceWithStreamingCost") => {
                conflict(
                    "switchPriceWithStreamingCost",
                    "streamingCost",
                    has("streamingCost"),
                );
                conflict(
                    "switchPriceWithStreamingCost",
                    "resourceRate",
                    number(s, "resourceRate").unwrap_or(0.) != 0.,
                );
            }
            "movement" => conflict(
                "ignoreMoveOrders",
                "moveSpeed",
                on("ignoreMoveOrders") && number(s, "moveSpeed").unwrap_or(1.) > 0.,
            ),
            "ai" if on("notPassivelyTargetedByOtherUnits") && yes("attack", "canAttack") => checks
                .report(
                    "RWMOD_PROPERTY_CONFLICT",
                    "可攻击单位不能设置 [ai] notPassivelyTargetedByOtherUnits:true".into(),
                    get(s, "notPassivelyTargetedByOtherUnits"),
                    json!({"properties":["canAttack","notPassivelyTargetedByOtherUnits"]}),
                ),
            _ => (),
        }
    }
}

pub(super) fn cycles(project: &str, refs: &[ProjectReference], diagnostics: &mut Vec<Diagnostic>) {
    for (kind, label) in [("fileInherits", "文件"), ("sectionInherits", "节")] {
        let mut graph = BTreeMap::<String, Vec<String>>::new();
        let mut paths = HashMap::new();
        for r in refs
            .iter()
            .filter(|r| r.kind == kind && !r.external && !r.resolved_symbol_ids.is_empty())
        {
            let id = if kind == "fileInherits" {
                path_key(&r.path)
            } else if r.effective != Some(false) {
                r.source_symbol_id.clone()
            } else {
                continue;
            };
            paths.insert(id.clone(), &r.path);
            let edges = graph.entry(id).or_default();
            if kind == "fileInherits" {
                edges.push(path_key(&r.target));
            } else {
                edges.extend(r.resolved_symbol_ids.iter().cloned());
            }
        }
        // 显式栈避免恶意长链耗尽线程栈。
        let mut finished = HashSet::new();
        let mut active = Vec::new();
        let mut positions = HashMap::new();
        let mut roots: Vec<_> = graph.keys().collect();
        roots.sort_by(|a, b| cmp_en(a, b));
        for root in roots {
            let mut stack = vec![(root, false)];
            while let Some((node, leaving)) = stack.pop() {
                if leaving {
                    active.pop();
                    positions.remove(node);
                    finished.insert(node);
                } else if let Some(&at) = positions.get(node) {
                    let mut cycle: Vec<&String> = active[at..].to_vec();
                    cycle.push(node);
                    let msg = cycle
                        .iter()
                        .map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join(" -> ");
                    let mut d = DiagnosticInput::new(
                        project,
                        "RWMOD_INHERITANCE_CYCLE",
                        DiagnosticCategory::Reference,
                        DiagnosticSeverity::Error,
                        format!("检测到{label}继承环：{msg}"),
                    );
                    d.path = paths.get(node).copied().cloned();
                    d.details.insert("cycle".into(), json!(cycle));
                    d.details.insert("inheritanceKind".into(), json!(label));
                    diagnostics.push(create_diagnostic(d));
                } else if !finished.contains(node) {
                    positions.insert(node, active.len());
                    active.push(node);
                    stack.push((node, true));
                    if let Some(edges) = graph.get(node) {
                        stack.extend(edges.iter().rev().map(|t| (t, false)));
                    }
                }
            }
        }
    }
}
