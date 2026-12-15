//! 零解码图片容器头解析（PNG/APNG、JPEG、GIF、WebP、BMP 像素宽高与动画帧数）。

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetVisualMetadata {
    pub format: String,
    pub width: u32,
    pub height: u32,
    pub frame_count: u32,
    pub animated: bool,
}

#[inline]
fn u16_le(b: &[u8], off: usize) -> Option<u16> {
    let s = b.get(off..off + 2)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

#[inline]
fn u16_be(b: &[u8], off: usize) -> Option<u16> {
    let s = b.get(off..off + 2)?;
    Some(u16::from_be_bytes([s[0], s[1]]))
}

#[inline]
fn u24_le(b: &[u8], off: usize) -> Option<u32> {
    let s = b.get(off..off + 3)?;
    Some((s[0] as u32) | ((s[1] as u32) << 8) | ((s[2] as u32) << 16))
}

#[inline]
fn u32_le(b: &[u8], off: usize) -> Option<u32> {
    let s = b.get(off..off + 4)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

#[inline]
fn u32_be(b: &[u8], off: usize) -> Option<u32> {
    let s = b.get(off..off + 4)?;
    Some(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}

fn parse_png(bytes: &[u8]) -> Option<AssetVisualMetadata> {
    if bytes.len() < 24 || bytes.get(1..4) != Some(b"PNG") {
        return None;
    }
    let width = u32_be(bytes, 16)?;
    let height = u32_be(bytes, 20)?;
    if width == 0 || height == 0 {
        return None;
    }
    let mut frame_count = 1u32;
    let mut offset = 8usize;
    while offset + 12 <= bytes.len() {
        let len = u32_be(bytes, offset)? as usize;
        let kind = bytes.get(offset + 4..offset + 8)?;
        if kind == b"acTL" && offset + 12 + len <= bytes.len() {
            if let Some(frames) = u32_be(bytes, offset + 8) {
                if frames > 0 {
                    frame_count = frames;
                }
            }
        }
        offset = offset.saturating_add(12).saturating_add(len);
        if kind == b"IEND" {
            break;
        }
    }
    Some(AssetVisualMetadata {
        format: "png".to_string(),
        width,
        height,
        frame_count,
        animated: frame_count > 1,
    })
}

fn parse_jpeg(bytes: &[u8]) -> Option<AssetVisualMetadata> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return None;
    }
    let mut offset = 2usize;
    while offset + 3 < bytes.len() {
        if bytes[offset] != 0xff {
            offset += 1;
            continue;
        }
        while offset < bytes.len() && bytes[offset] == 0xff {
            offset += 1;
        }
        if offset >= bytes.len() {
            break;
        }
        let marker = bytes[offset];
        offset += 1;
        if marker == 0xd9 || marker == 0xda {
            break;
        }
        if (0xd0..=0xd7).contains(&marker) || marker == 0x01 {
            continue;
        }
        let len = u16_be(bytes, offset)? as usize;
        if len < 2 || offset + len > bytes.len() {
            break;
        }
        let is_sof = matches!(
            marker,
            0xc0 | 0xc1 | 0xc2 | 0xc3 | 0xc5 | 0xc6 | 0xc7 | 0xc9 | 0xca | 0xcb | 0xcd | 0xce | 0xcf
        );
        if is_sof && len >= 7 {
            let height = u16_be(bytes, offset + 3)? as u32;
            let width = u16_be(bytes, offset + 5)? as u32;
            if width > 0 && height > 0 {
                return Some(AssetVisualMetadata {
                    format: "jpeg".to_string(),
                    width,
                    height,
                    frame_count: 1,
                    animated: false,
                });
            }
        }
        offset += len;
    }
    None
}

fn parse_gif(bytes: &[u8]) -> Option<AssetVisualMetadata> {
    if bytes.len() < 10 || (bytes.get(0..6) != Some(b"GIF87a") && bytes.get(0..6) != Some(b"GIF89a"))
    {
        return None;
    }
    let width = u16_le(bytes, 6)? as u32;
    let height = u16_le(bytes, 8)? as u32;
    if width == 0 || height == 0 {
        return None;
    }
    Some(AssetVisualMetadata {
        format: "gif".to_string(),
        width,
        height,
        frame_count: 1,
        animated: false,
    })
}

fn parse_bmp(bytes: &[u8]) -> Option<AssetVisualMetadata> {
    if bytes.len() < 26 || bytes.get(0..2) != Some(b"BM") {
        return None;
    }
    let width = u32_le(bytes, 18)? as i32;
    let height = u32_le(bytes, 22)? as i32;
    let w = width.unsigned_abs();
    let h = height.unsigned_abs();
    if w == 0 || h == 0 {
        return None;
    }
    Some(AssetVisualMetadata {
        format: "bmp".to_string(),
        width: w,
        height: h,
        frame_count: 1,
        animated: false,
    })
}

fn parse_webp(bytes: &[u8]) -> Option<AssetVisualMetadata> {
    if bytes.len() < 30 || bytes.get(0..4) != Some(b"RIFF") || bytes.get(8..12) != Some(b"WEBP") {
        return None;
    }
    let chunk = bytes.get(12..16)?;
    let (width, height, animated) = match chunk {
        b"VP8X" => {
            let flags = *bytes.get(20)?;
            let w = u24_le(bytes, 24)? + 1;
            let h = u24_le(bytes, 27)? + 1;
            (w, h, (flags & 0x02) != 0)
        }
        b"VP8 " => {
            if bytes.get(23..26) != Some(&[0x9d, 0x01, 0x2a]) {
                return None;
            }
            let w = (u16_le(bytes, 26)? & 0x3fff) as u32;
            let h = (u16_le(bytes, 28)? & 0x3fff) as u32;
            (w, h, false)
        }
        b"VP8L" => {
            let bits = u32_le(bytes, 21)?;
            let w = (bits & 0x3fff) + 1;
            let h = ((bits >> 14) & 0x3fff) + 1;
            (w, h, false)
        }
        _ => return None,
    };
    if width == 0 || height == 0 {
        return None;
    }
    Some(AssetVisualMetadata {
        format: "webp".to_string(),
        width,
        height,
        frame_count: 1,
        animated,
    })
}

pub fn parse_asset_visual_metadata(bytes: &[u8]) -> Option<AssetVisualMetadata> {
    parse_png(bytes)
        .or_else(|| parse_jpeg(bytes))
        .or_else(|| parse_gif(bytes))
        .or_else(|| parse_webp(bytes))
        .or_else(|| parse_bmp(bytes))
}

use crate::effective::{resolve_effective, EffectiveIndex, EffectiveLookups};
use crate::error::CoreError;
use crate::paths::path_key;
use crate::types::{IndexedAsset, ProjectIndex, ProjectReference};
use rwmod_schema::cmp_en;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

pub const DEFAULT_TILE_SIZE_PX: f64 = 20.0;

fn parse_vis_num(raw: Option<&str>) -> Value {
    let Some(r) = raw else {
        return json!({ "raw": Value::Null, "value": Value::Null });
    };
    let trimmed = r.trim();
    match trimmed.parse::<f64>() {
        Ok(v) if v.is_finite() => json!({ "raw": trimmed, "value": v }),
        _ => json!({ "raw": trimmed, "value": Value::Null }),
    }
}

fn vis_num_val(props: &HashMap<String, String>, keys: &[&str]) -> (Option<String>, Option<f64>) {
    for &k in keys {
        if let Some(v) = props.get(&k.to_lowercase()) {
            let t = v.trim();
            let parsed = t.parse::<f64>().ok().filter(|n| n.is_finite());
            return (Some(t.to_string()), parsed);
        }
    }
    (None, None)
}

fn vis_str_val(props: &HashMap<String, String>, keys: &[&str]) -> Value {
    for &k in keys {
        if let Some(v) = props.get(&k.to_lowercase()) {
            return json!({ "raw": v.trim() });
        }
    }
    json!({ "raw": Value::Null })
}

fn num_or_default(pair: &(Option<String>, Option<f64>), fallback: f64) -> Option<f64> {
    if pair.0.is_none() {
        Some(fallback)
    } else {
        pair.1
    }
}

fn pair_to_json(pair: &(Option<String>, Option<f64>)) -> Value {
    json!({ "raw": pair.0, "value": pair.1.map(round_display) })
}

fn round_display(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn display_metrics_json(
    fw: u32,
    fh: u32,
    sx: Option<f64>,
    sy: Option<f64>,
    tile_size: f64,
) -> Value {
    let w_px = sx.map(|s| fw as f64 * s);
    let h_px = sy.map(|s| fh as f64 * s);
    let uniform = match (sx, sy) {
        (Some(a), Some(b)) if (a - b).abs() == 0.0 => Some(round_display(a)),
        _ => None,
    };
    json!({
        "scaleFactor": uniform,
        "scaleFactorX": sx.map(round_display),
        "scaleFactorY": sy.map(round_display),
        "widthPx": w_px.map(round_display),
        "heightPx": h_px.map(round_display),
        "widthTiles": w_px.map(|w| round_display(w / tile_size)),
        "heightTiles": h_px.map(|h| round_display(h / tile_size)),
    })
}

fn context_identity(section: Option<&str>) -> (&'static str, String) {
    let Some(sec) = section else {
        return ("file", String::new());
    };
    let lower = sec.to_lowercase();
    for &(prefix, kind) in &[
        ("turret_", "turret"),
        ("projectile_", "projectile"),
        ("effect_", "effect"),
        ("decal_", "decal"),
        ("animation_", "animation"),
        ("attachment_", "attachment"),
        ("leg_", "leg"),
        ("arm_", "arm"),
    ] {
        if lower.starts_with(prefix) && sec.len() > prefix.len() {
            return (kind, sec[prefix.len()..].to_string());
        }
    }
    ("section", sec.to_string())
}

fn usage_for(sym_kind: &str, section: Option<&str>, prop_key: &str) -> &'static str {
    if sym_kind == "turret" || prop_key.to_lowercase().contains("turret") {
        return "turret";
    }
    match sym_kind {
        "effect" => "effect",
        "decal" => "decal",
        "projectile" => "projectile",
        _ if section.is_some_and(|s| s.eq_ignore_ascii_case("graphics")) => "graphics",
        _ => "other",
    }
}

/// 描述指定素材文件的容器视觉元数据及其在各有效引用上下文中的引擎显示尺寸。
pub fn describe_asset_visual(
    index: &ProjectIndex,
    asset_path: &str,
    tile_size_px: f64,
    global_scale: f64,
    max_references: usize,
) -> Result<Value, CoreError> {
    if !tile_size_px.is_finite() || tile_size_px <= 0.0 {
        return Err(CoreError::Message("tileSizePx 必须是正数".to_string()));
    }
    if !global_scale.is_finite() || global_scale <= 0.0 {
        return Err(CoreError::Message("globalScale 必须是正数".to_string()));
    }
    if !(1..=1000).contains(&max_references) {
        return Err(CoreError::Message("maxReferences 必须是 1 到 1000 的整数".to_string()));
    }
    let pk = path_key(asset_path);
    let asset: &IndexedAsset = index
        .assets
        .iter()
        .find(|a| path_key(&a.path) == pk)
        .ok_or_else(|| CoreError::NotFound(format!("项目中不存在素材：{asset_path}")))?;

    let asset_sym_id = index
        .symbols
        .iter()
        .find(|s| s.kind == "asset" && path_key(&s.path) == pk)
        .map(|s| s.symbol_id.as_str());

    let asset_refs: Vec<&ProjectReference> = match asset_sym_id {
        None => Vec::new(),
        Some(sid) => index
            .references
            .iter()
            .filter(|r| r.kind == "assetUse" && r.resolved_symbol_ids.iter().any(|id| id == sid))
            .collect(),
    };
    let eff_refs: Vec<&ProjectReference> = asset_refs
        .iter()
        .copied()
        .filter(|r| r.effective != Some(false) && r.consumer_path.is_some())
        .collect();
    let chosen = if !eff_refs.is_empty() { eff_refs } else { asset_refs };

    let syms_by_id: HashMap<&str, &crate::types::ProjectSymbol> = index
        .symbols
        .iter()
        .map(|s| (s.symbol_id.as_str(), s))
        .collect();
    let mut ctx_map: BTreeMap<String, (String, Option<String>, &'static str, String, String)> =
        BTreeMap::new();
    for r in chosen {
        let Some(sym) = syms_by_id.get(r.source_symbol_id.as_str()) else {
            continue;
        };
        let path = r.consumer_path.clone().unwrap_or_else(|| sym.path.clone());
        let sec = r.section.clone().or_else(|| sym.section.clone());
        let (skind, sname) = context_identity(sec.as_deref());
        let pkey = r.property_key.clone().unwrap_or_default();
        let key = format!("{}\0{}\0{pkey}", path_key(&path), sec.as_deref().unwrap_or(""));
        ctx_map.insert(key, (path, sec, skind, sname, pkey));
    }
    let mut contexts: Vec<_> = ctx_map.into_values().collect();
    contexts.sort_by(|a, b| {
        cmp_en(&a.0, &b.0)
            .then_with(|| cmp_en(a.1.as_deref().unwrap_or(""), b.1.as_deref().unwrap_or("")))
            .then_with(|| cmp_en(&a.4, &b.4))
    });

    let eff_idx = EffectiveIndex {
        config: &index.config,
        config_files: &index.config_files,
        references: &index.references,
    };
    let lookups = EffectiveLookups::build(&eff_idx);
    let load_props = |path: &str, sec: Option<&str>| -> HashMap<String, String> {
        let Some(s) = sec else { return HashMap::new() };
        resolve_effective(&eff_idx, &lookups, path, Some(s))
            .map(|e| {
                e.properties
                    .into_iter()
                    .map(|p| (p.key.to_lowercase(), p.value))
                    .collect()
            })
            .unwrap_or_default()
    };

    let mut references_out: Vec<Value> = Vec::new();
    if let Some(container) = &asset.visual {
        for (path, section, sym_kind, sym_name, prop_key) in contexts {
            let primary = load_props(&path, section.as_deref());
            let graphics = load_props(&path, Some("graphics"));
            let core = load_props(&path, Some("core"));
            let usage = usage_for(sym_kind, section.as_deref(), &prop_key);
            let empty_map = HashMap::new();
            let frame_props = if matches!(usage, "graphics" | "effect" | "decal") {
                &primary
            } else {
                &empty_map
            };
            let total_frames = vis_num_val(frame_props, &["total_frames", "totalFrames"]);
            let exp_fw = vis_num_val(frame_props, &["frame_width", "frameWidth"]);
            let exp_fh = vis_num_val(frame_props, &["frame_height", "frameHeight"]);
            let uses_frames = usage == "effect"
                || usage == "decal"
                || (usage == "graphics" && prop_key.eq_ignore_ascii_case("image"));
            let count: u32 = match total_frames.1 {
                Some(v) if uses_frames && v.fract() == 0.0 && v > 0.0 => v as u32,
                _ => 1,
            };
            let fw: u32 = match exp_fw.1 {
                Some(v) if uses_frames && v > 0.0 => (v.trunc() as u32).max(1),
                _ if uses_frames => (container.width / count).max(1),
                _ => container.width,
            };
            let fh: u32 = match exp_fh.1 {
                Some(v) if uses_frames && v > 0.0 => (v.trunc() as u32).max(1),
                _ => container.height,
            };

            let empty_pair = (None, None);
            let scale_images_to = if usage == "graphics" {
                vis_num_val(&primary, &["scaleImagesTo", "scale_images_to"])
            } else {
                empty_pair.clone()
            };
            let image_scale = if usage == "graphics" || usage == "decal" {
                vis_num_val(&primary, &["imageScale", "image_scale"])
            } else {
                empty_pair.clone()
            };
            let scale_turret_to = if usage == "turret" {
                vis_num_val(&graphics, &["scaleTurretImagesTo", "scale_turret_images_to"])
            } else {
                empty_pair.clone()
            };
            let turret_scale = if usage == "turret" {
                vis_num_val(&graphics, &["turretImageScale", "turret_image_scale"])
            } else {
                empty_pair.clone()
            };
            let image_scale_x = if usage == "decal" {
                vis_num_val(&primary, &["imageScaleX", "image_scale_x"])
            } else {
                empty_pair.clone()
            };
            let image_scale_y = if usage == "decal" {
                vis_num_val(&primary, &["imageScaleY", "image_scale_y"])
            } else {
                empty_pair.clone()
            };
            let draw_size = if usage == "projectile" {
                vis_num_val(&primary, &["drawSize", "draw_size"])
            } else {
                empty_pair.clone()
            };
            let core_global_scale = vis_num_val(&core, &["globalScale", "global_scale"]);
            let core_scale = num_or_default(&core_global_scale, 1.0);
            let eff_global_scale = core_scale.map(|cs| cs * global_scale);
            let radius = vis_num_val(&core, &["radius"]);

            let eff_scale_from = if usage == "effect" {
                vis_num_val(&primary, &["scaleFrom", "scale_from"])
            } else {
                empty_pair.clone()
            };
            let eff_scale_to = if usage == "effect" {
                vis_num_val(&primary, &["scaleTo", "scale_to"])
            } else {
                empty_pair.clone()
            };

            let (mut sx, mut sy, mut end_s) = (Some(1.0f64), Some(1.0f64), None);
            if usage == "graphics" || usage == "turret" {
                let target_size = if usage == "turret" { &scale_turret_to } else { &scale_images_to };
                let target_scale = if usage == "turret" { &turret_scale } else { &image_scale };
                let ts_val = num_or_default(target_scale, 1.0);
                if (target_size.0.is_some() && target_size.1.is_none()) || ts_val.is_none() {
                    sx = None;
                    sy = None;
                } else if let Some(sz) = target_size.1.filter(|&v| v > 0.0) {
                    let f = eff_global_scale.map(|egs| (sz * egs / fw as f64) * ts_val.unwrap());
                    sx = f;
                    sy = f;
                } else {
                    sx = ts_val;
                    sy = ts_val;
                }
            } else if usage == "effect" {
                sx = num_or_default(&eff_scale_from, 1.0);
                sy = sx;
                end_s = num_or_default(&eff_scale_to, 1.0);
            } else if usage == "decal" {
                let b = num_or_default(&image_scale, 1.0);
                let x = num_or_default(&image_scale_x, 1.0);
                let y = num_or_default(&image_scale_y, 1.0);
                sx = b.zip(x).map(|(a, c)| a * c);
                sy = b.zip(y).map(|(a, c)| a * c);
            } else if usage == "projectile" {
                let sz = num_or_default(&draw_size, 1.0);
                let f = sz.zip(eff_global_scale).map(|(a, b)| a * b);
                sx = f;
                sy = f;
            }

            let display = display_metrics_json(fw, fh, sx, sy, tile_size_px);
            let display_end = if usage == "effect" {
                Some(display_metrics_json(fw, fh, end_s, end_s, tile_size_px))
            } else {
                None
            };
            let runtime_radius_px = radius.1.zip(core_scale).map(|(r, cs)| (r * cs).trunc());
            let mut notes: Vec<&str> = Vec::new();
            if uses_frames && total_frames.0.is_none() {
                notes.push("引擎默认 total_frames=1；未从配置猜测图集帧数");
            }
            if usage == "turret" {
                notes.push("炮塔图像按原版使用整张纹理作为单帧，并以整图宽度作为 scaleTurretImagesTo 的分母");
            }
            if sx.is_none() || sy.is_none() {
                notes.push("缩放表达式不是可直接求值的数字，显示尺寸保持未知");
            }
            if container.animated {
                notes.push("文件容器本身包含动画帧；RWMod 图集帧数仍以 total_frames/frame_width 为准");
            }

            let _ = parse_vis_num;
            let mut ref_obj = serde_json::Map::new();
            ref_obj.insert("path".to_string(), json!(path));
            ref_obj.insert("section".to_string(), json!(section));
            ref_obj.insert("symbolKind".to_string(), json!(sym_kind));
            ref_obj.insert("symbolName".to_string(), json!(sym_name));
            ref_obj.insert("propertyKey".to_string(), json!(prop_key));
            ref_obj.insert("usage".to_string(), json!(usage));

            let insert_pair =
                |obj: &mut serde_json::Map<String, Value>, name: &str, pair: &(Option<String>, Option<f64>)| {
                    if pair.0.is_some() || pair.1.is_some() {
                        obj.insert(name.to_string(), pair_to_json(pair));
                    }
                };
            insert_pair(&mut ref_obj, "totalFrames", &total_frames);
            if exp_fw.0.is_some() {
                ref_obj.insert(
                    "frameWidth".to_string(),
                    json!({ "raw": exp_fw.0, "value": round_display(exp_fw.1.unwrap_or(fw as f64)) }),
                );
            }
            if exp_fh.0.is_some() {
                ref_obj.insert(
                    "frameHeight".to_string(),
                    json!({ "raw": exp_fh.0, "value": round_display(exp_fh.1.unwrap_or(fh as f64)) }),
                );
            }
            insert_pair(&mut ref_obj, "scaleImagesTo", &scale_images_to);
            insert_pair(&mut ref_obj, "imageScale", &image_scale);
            insert_pair(&mut ref_obj, "scaleTurretImagesTo", &scale_turret_to);
            insert_pair(&mut ref_obj, "turretImageScale", &turret_scale);
            insert_pair(&mut ref_obj, "imageScaleX", &image_scale_x);
            insert_pair(&mut ref_obj, "imageScaleY", &image_scale_y);
            insert_pair(&mut ref_obj, "drawSize", &draw_size);
            insert_pair(&mut ref_obj, "coreGlobalScale", &core_global_scale);
            insert_pair(&mut ref_obj, "radius", &radius);

            let mut anim_obj = serde_json::Map::new();
            insert_pair(&mut anim_obj, "frameStart", &vis_num_val(&primary, &["animateFrameStart", "animate_frame_start"]));
            insert_pair(&mut anim_obj, "frameEnd", &vis_num_val(&primary, &["animateFrameEnd", "animate_frame_end"]));
            insert_pair(&mut anim_obj, "frameSpeed", &vis_num_val(&primary, &["animateFrameSpeed", "animate_frame_speed"]));
            let looping_v = vis_str_val(&primary, &["animateFrameLooping", "animate_frame_looping"]);
            if !looping_v["raw"].is_null() {
                anim_obj.insert("looping".to_string(), looping_v);
            }
            let ping_pong_v = vis_str_val(&primary, &["animateFramePingPong", "animate_frame_ping_pong", "pingPong"]);
            if !ping_pong_v["raw"].is_null() {
                anim_obj.insert("pingPong".to_string(), ping_pong_v);
            }
            if !anim_obj.is_empty() {
                ref_obj.insert("animation".to_string(), Value::Object(anim_obj));
            }

            if usage == "effect" {
                let mut eff_obj = serde_json::Map::new();
                insert_pair(&mut eff_obj, "scaleFrom", &eff_scale_from);
                insert_pair(&mut eff_obj, "scaleTo", &eff_scale_to);
                insert_pair(&mut eff_obj, "life", &vis_num_val(&primary, &["life"]));
                insert_pair(&mut eff_obj, "fadeInTime", &vis_num_val(&primary, &["fadeInTime", "fade_in_time"]));
                for (field, keys) in [
                    ("fadeOut", &["fadeOut", "fade_out"][..]),
                    ("attachedToUnit", &["attachedToUnit", "attached_to_unit"][..]),
                    ("liveAfterAttachedDies", &["liveAfterAttachedDies", "live_after_attached_dies"][..]),
                    ("drawUnderUnits", &["drawUnderUnits", "draw_under_units"][..]),
                    ("createWhenOverLand", &["createWhenOverLand", "create_when_over_land"][..]),
                    ("createWhenOverLiquid", &["createWhenOverLiquid", "create_when_over_liquid"][..]),
                ] {
                    let v = vis_str_val(&primary, keys);
                    if !v["raw"].is_null() {
                        eff_obj.insert(field.to_string(), v);
                    }
                }
                if !eff_obj.is_empty() {
                    ref_obj.insert("effect".to_string(), Value::Object(eff_obj));
                }
            }

            if let Some(egs) = eff_global_scale {
                if (egs - global_scale).abs() > f64::EPSILON {
                    ref_obj.insert("effectiveGlobalScale".to_string(), json!(round_display(egs)));
                }
            }
            ref_obj.insert(
                "frame".to_string(),
                json!({
                    "count": count,
                    "widthPx": fw,
                    "heightPx": fh,
                    "widthTiles": round_display(fw as f64 / tile_size_px),
                    "heightTiles": round_display(fh as f64 / tile_size_px),
                }),
            );
            ref_obj.insert("display".to_string(), display);
            if let Some(de) = display_end {
                ref_obj.insert("displayEnd".to_string(), de);
            }
            if let Some(rr) = runtime_radius_px {
                ref_obj.insert("runtimeRadiusPx".to_string(), json!(rr));
                ref_obj.insert("radiusTiles".to_string(), json!(round_display(rr / tile_size_px)));
            }
            if !notes.is_empty() {
                ref_obj.insert("notes".to_string(), json!(notes));
            }
            references_out.push(Value::Object(ref_obj));
        }
    }

    let mut warnings: Vec<&str> = Vec::new();
    if asset.visual.is_none() {
        warnings.push("该素材不是已支持的栅格图像，无法从头信息得到像素尺寸");
    }
    if references_out.is_empty() {
        warnings.push("没有解析到指向该素材的本地 assetUse 引用");
    }
    let ref_count = references_out.len();
    let truncated = ref_count > max_references;
    references_out.truncate(max_references);

    // 将在多条引用中重复出现的 notes 去重上提到顶层 sharedNotes
    let mut note_freq: HashMap<String, usize> = HashMap::new();
    for item in &references_out {
        if let Some(arr) = item.get("notes").and_then(Value::as_array) {
            let mut uniq: HashSet<&str> = HashSet::new();
            for n in arr {
                if let Some(s) = n.as_str() {
                    if uniq.insert(s) {
                        *note_freq.entry(s.to_string()).or_insert(0) += 1;
                    }
                }
            }
        }
    }
    let mut shared_notes: Vec<String> = note_freq
        .into_iter()
        .filter(|(_, c)| *c >= 2)
        .map(|(n, _)| n)
        .collect();
    shared_notes.sort_by(|a, b| cmp_en(a, b));
    if !shared_notes.is_empty() {
        let shared_set: HashSet<&str> = shared_notes.iter().map(String::as_str).collect();
        for item in &mut references_out {
            if let Some(obj) = item.as_object_mut() {
                let remaining: Vec<Value> = obj
                    .get("notes")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter(|v| v.as_str().is_none_or(|s| !shared_set.contains(s)))
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                if remaining.is_empty() {
                    obj.remove("notes");
                } else {
                    obj.insert("notes".to_string(), Value::Array(remaining));
                }
            }
        }
    }

    let mut out = serde_json::Map::new();
    out.insert("path".to_string(), json!(asset.path));
    out.insert("contentHash".to_string(), json!(asset.content_hash));
    out.insert("size".to_string(), json!(asset.size));
    out.insert("visual".to_string(), json!(asset.visual));
    out.insert("tileSizePx".to_string(), json!(tile_size_px));
    out.insert("globalScale".to_string(), json!(global_scale));
    out.insert("referenceCount".to_string(), json!(ref_count));
    out.insert("truncated".to_string(), json!(truncated));
    if !shared_notes.is_empty() {
        out.insert("sharedNotes".to_string(), json!(shared_notes));
    }
    out.insert("references".to_string(), Value::Array(references_out));
    out.insert("warnings".to_string(), json!(warnings));
    Ok(Value::Object(out))
}
