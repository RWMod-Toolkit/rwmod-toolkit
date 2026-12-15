//! RWMod visual 扩展原生计算核（Rust N-API）：
//! - 像素变换：crop / resizeNearest / resizeSmooth / flip / rotate / composite / replaceGreenWithTeamColor
//! - 精灵切图：segmentSprites（4-邻接 BFS + 并查集框距合并）/ detectSobelRegions
//! - 无损 PNG 编解码：encodePngRgba / decodePngRgba（flate2 + crc32fast）
//! - 伪 3D 体素化与多轴切片渲染：voxelizePseudo3d（三轴重心坐标光栅化 + 旋转翻转 + 图集拼接）

use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::HashMap;
use std::io::{Read, Write};

const CHANNELS: usize = 4;
const MAX_PIXELS: usize = 64_000_000;
const MAX_SIDE: usize = 16_384;
const PNG_SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

/// 与 JS `Math.round` 对齐的半入正向取整（非负数用截断指令避免 libm floor 调用）。
#[inline(always)]
fn js_round(v: f64) -> f64 {
    if v >= 0.0 {
        ((v + 0.5) as i64) as f64
    } else {
        (v + 0.5).floor()
    }
}

#[inline(always)]
fn clamp_u8(v: f64) -> u8 {
    if v <= 0.0 {
        0
    } else if v >= 254.5 {
        255
    } else {
        (v + 0.5) as u8
    }
}

fn check_rgba(data: &[u8], width: u32, height: u32) -> Result<(usize, usize)> {
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 {
        return Err(Error::from_reason("图像宽度/高度必须是大于等于 1 的整数"));
    }
    if w > MAX_SIDE || h > MAX_SIDE {
        return Err(Error::from_reason("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px"));
    }
    if w.saturating_mul(h) > MAX_PIXELS {
        return Err(Error::from_reason("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M"));
    }
    if data.len() != w * h * CHANNELS {
        return Err(Error::from_reason("RWMOD_VISUAL_RGBA_LENGTH：RGBA 数据长度与尺寸不匹配"));
    }
    Ok((w, h))
}

#[napi]
pub fn crop_rgba(
    data: &[u8],
    width: u32,
    height: u32,
    rx: u32,
    ry: u32,
    rw: u32,
    rh: u32,
) -> Result<Buffer> {
    let (w, h) = check_rgba(data, width, height)?;
    let (rx, ry, rw, rh) = (rx as usize, ry as usize, rw as usize, rh as usize);
    if rw == 0 || rh == 0 || rx + rw > w || ry + rh > h {
        return Err(Error::from_reason("RWMOD_VISUAL_RECT_OUT_OF_BOUNDS：矩形超出图像范围"));
    }
    let row_bytes = rw * CHANNELS;
    let mut out = vec![0u8; rh * row_bytes];
    for y in 0..rh {
        let src_start = ((ry + y) * w + rx) * CHANNELS;
        let dst_start = y * row_bytes;
        out[dst_start..dst_start + row_bytes]
            .copy_from_slice(&data[src_start..src_start + row_bytes]);
    }
    Ok(out.into())
}

#[napi]
pub fn resize_rgba_nearest(
    data: &[u8],
    width: u32,
    height: u32,
    out_width: u32,
    out_height: u32,
) -> Result<Buffer> {
    let (w, h) = check_rgba(data, width, height)?;
    let (ow, oh) = (out_width as usize, out_height as usize);
    if ow == 0 || oh == 0 {
        return Err(Error::from_reason("目标尺寸必须是大于等于 1 的整数"));
    }
    if ow > MAX_SIDE || oh > MAX_SIDE {
        return Err(Error::from_reason("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px"));
    }
    if ow.saturating_mul(oh) > MAX_PIXELS {
        return Err(Error::from_reason("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M"));
    }
    let mut out = vec![0u8; ow * oh * CHANNELS];
    let sx_lut: Vec<usize> = (0..ow)
        .map(|x| ((x as u64 * w as u64) / ow as u64).min((w - 1) as u64) as usize * CHANNELS)
        .collect();
    for y in 0..oh {
        let sy = ((y as u64 * h as u64) / oh as u64).min((h - 1) as u64) as usize;
        let src_row = &data[sy * w * CHANNELS..(sy + 1) * w * CHANNELS];
        let dst_row = &mut out[y * ow * CHANNELS..(y + 1) * ow * CHANNELS];
        for (x, &sx_off) in sx_lut.iter().enumerate() {
            let d = x * CHANNELS;
            dst_row[d..d + 4].copy_from_slice(&src_row[sx_off..sx_off + 4]);
        }
    }
    Ok(out.into())
}

#[napi]
pub fn resize_rgba_smooth(
    data: &[u8],
    width: u32,
    height: u32,
    out_width: u32,
    out_height: u32,
) -> Result<Buffer> {
    let (w, h) = check_rgba(data, width, height)?;
    let (ow, oh) = (out_width as usize, out_height as usize);
    if ow == 0 || oh == 0 {
        return Err(Error::from_reason("目标尺寸必须是大于等于 1 的整数"));
    }
    if ow > MAX_SIDE || oh > MAX_SIDE {
        return Err(Error::from_reason("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px"));
    }
    if ow.saturating_mul(oh) > MAX_PIXELS {
        return Err(Error::from_reason("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M"));
    }
    let mut out = vec![0u8; ow * oh * CHANNELS];
    // 预计算水平采样坐标与权重，避免内层重复除法
    let x_samples: Vec<(usize, usize, f64, f64)> = (0..ow)
        .map(|x| {
            let sx = if ow == 1 {
                0.0
            } else {
                (x as f64 * (w - 1) as f64) / (ow - 1) as f64
            };
            let x0 = sx.floor() as usize;
            let x1 = (x0 + 1).min(w - 1);
            let fx = sx - x0 as f64;
            (x0 * CHANNELS, x1 * CHANNELS, 1.0 - fx, fx)
        })
        .collect();

    let row_stride = w * CHANNELS;
    for y in 0..oh {
        let sy = if oh == 1 {
            0.0
        } else {
            (y as f64 * (h - 1) as f64) / (oh - 1) as f64
        };
        let y0 = sy.floor() as usize;
        let y1 = (y0 + 1).min(h - 1);
        let fy = sy - y0 as f64;
        let inv_fy = 1.0 - fy;
        let row0 = &data[y0 * row_stride..(y0 + 1) * row_stride];
        let row1 = &data[y1 * row_stride..(y1 + 1) * row_stride];
        let dst_row = &mut out[y * ow * CHANNELS..(y + 1) * ow * CHANNELS];

        for (x, &(x0_off, x1_off, inv_fx, fx)) in x_samples.iter().enumerate() {
            let d = x * CHANNELS;
            for c in 0..4 {
                let a = row0[x0_off + c] as f64 * inv_fx + row0[x1_off + c] as f64 * fx;
                let b = row1[x0_off + c] as f64 * inv_fx + row1[x1_off + c] as f64 * fx;
                dst_row[d + c] = clamp_u8(a * inv_fy + b * fy);
            }
        }
    }
    Ok(out.into())
}

#[napi]
pub fn flip_rgba(data: &[u8], width: u32, height: u32, axis: String) -> Result<Buffer> {
    let (w, h) = check_rgba(data, width, height)?;
    let flip_x = axis == "x" || axis == "both";
    let flip_y = axis == "y" || axis == "both";
    let row_bytes = w * CHANNELS;
    let mut out = vec![0u8; data.len()];
    for y in 0..h {
        let sy = if flip_y { h - y - 1 } else { y };
        let src_row = &data[sy * row_bytes..(sy + 1) * row_bytes];
        let dst_row = &mut out[y * row_bytes..(y + 1) * row_bytes];
        if !flip_x {
            dst_row.copy_from_slice(src_row);
        } else {
            for x in 0..w {
                let s = (w - x - 1) * CHANNELS;
                let d = x * CHANNELS;
                dst_row[d..d + 4].copy_from_slice(&src_row[s..s + 4]);
            }
        }
    }
    Ok(out.into())
}

#[napi]
pub fn rotate_rgba(data: &[u8], width: u32, height: u32, degrees: u32) -> Result<Buffer> {
    let (w, h) = check_rgba(data, width, height)?;
    if degrees == 0 {
        return Ok(data.to_vec().into());
    }
    if degrees != 90 && degrees != 180 && degrees != 270 {
        return Err(Error::from_reason("rotate degrees 只能是 0/90/180/270"));
    }
    let out_w = if degrees == 90 || degrees == 270 { h } else { w };
    let mut out = vec![0u8; data.len()];
    match degrees {
        90 => {
            for y in 0..h {
                let tx = h - y - 1;
                for x in 0..w {
                    let s = (y * w + x) * CHANNELS;
                    let d = (x * out_w + tx) * CHANNELS;
                    out[d..d + 4].copy_from_slice(&data[s..s + 4]);
                }
            }
        }
        180 => {
            let total = w * h;
            for i in 0..total {
                let s = i * CHANNELS;
                let d = (total - 1 - i) * CHANNELS;
                out[d..d + 4].copy_from_slice(&data[s..s + 4]);
            }
        }
        270 => {
            for y in 0..h {
                for x in 0..w {
                    let s = (y * w + x) * CHANNELS;
                    let d = ((w - x - 1) * out_w + y) * CHANNELS;
                    out[d..d + 4].copy_from_slice(&data[s..s + 4]);
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(out.into())
}

#[inline]
fn blend_channel(src: u8, dst: u8, mode: u8) -> f64 {
    match mode {
        1 => js_round((src as f64 * dst as f64) / 255.0),
        2 => 255.0 - js_round(((255 - src) as f64 * (255 - dst) as f64) / 255.0),
        3 => (src as u16 + dst as u16).min(255) as f64,
        _ => src as f64,
    }
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn composite_rgba(
    base: &[u8],
    bw: u32,
    bh: u32,
    layer: &[u8],
    lw: u32,
    lh: u32,
    ox: i32,
    oy: i32,
    blend: String,
) -> Result<Buffer> {
    let (bw, bh) = check_rgba(base, bw, bh)?;
    let (lw, lh) = check_rgba(layer, lw, lh)?;
    let mode: u8 = match blend.as_str() {
        "source-over" => 0,
        "multiply" => 1,
        "screen" => 2,
        "add" => 3,
        _ => {
            return Err(Error::from_reason(
                "RWMOD_VISUAL_BLEND_UNSUPPORTED：混合模式只能是 source-over/multiply/screen/add",
            ))
        }
    };
    let mut out = base.to_vec();
    let ly_start = (-oy).max(0) as usize;
    let ly_end = (bh as i32 - oy).min(lh as i32).max(0) as usize;
    let lx_start = (-ox).max(0) as usize;
    let lx_end = (bw as i32 - ox).min(lw as i32).max(0) as usize;

    for ly in ly_start..ly_end {
        let by = (oy + ly as i32) as usize;
        for lx in lx_start..lx_end {
            let bx = (ox + lx as i32) as usize;
            let s = (ly * lw + lx) * CHANNELS;
            let d = (by * bw + bx) * CHANNELS;
            let sa = layer[s + 3] as f64 / 255.0;
            let da = out[d + 3] as f64 / 255.0;
            let out_a = sa + da * (1.0 - sa);
            if out_a == 0.0 {
                out[d..d + 4].fill(0);
                continue;
            }
            for c in 0..3 {
                let sc = blend_channel(layer[s + c], out[d + c], mode);
                let val = (sc * sa + out[d + c] as f64 * da * (1.0 - sa)) / out_a;
                out[d + c] = clamp_u8(val);
            }
            out[d + 3] = js_round(out_a * 255.0) as u8;
        }
    }
    Ok(out.into())
}

#[napi(object)]
pub struct TeamColorNativeResult {
    pub data: Buffer,
    pub changed_pixels: u32,
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub fn replace_green_with_team_color(
    data: &[u8],
    threshold: f64,
    green_boost: f64,
    mode: String,
    has_target: bool,
    tr: f64,
    tg: f64,
    tb: f64,
) -> Result<TeamColorNativeResult> {
    let mode_id: u8 = match mode.as_str() {
        "legacy" | "green" => 0,
        "static" | "original" => 1,
        "sample" => {
            if !has_target {
                return Err(Error::from_reason("sample 队伍色模式必须提供 targetColor"));
            }
            2
        }
        _ => return Err(Error::from_reason("队伍色 mode 无效")),
    };
    let mut out = data.to_vec();
    let mut changed_pixels: u32 = 0;
    for px in out.chunks_exact_mut(CHANNELS) {
        let red = px[0] as f64;
        let green = clamp_u8(px[1] as f64 + green_boost) as f64;
        let blue = px[2] as f64;
        let matches = match mode_id {
            2 => (red - tr).abs() <= threshold && (green - tg).abs() <= threshold && (blue - tb).abs() <= threshold,
            1 => green > red && green > blue,
            _ => green - red.max(blue) >= threshold,
        };
        if !matches {
            continue;
        }
        let avg = js_round((red + blue) / 2.0);
        let neutral = avg.clamp(0.0, (green - 1.0).max(0.0)) as u8;
        let g_u8 = green as u8;
        if px[0] != neutral || px[1] != g_u8 || px[2] != neutral {
            px[0] = neutral;
            px[1] = g_u8;
            px[2] = neutral;
            changed_pixels += 1;
        }
    }
    Ok(TeamColorNativeResult {
        data: out.into(),
        changed_pixels,
    })
}

/// 4-邻接连通域分割 + 并查集矩形框合并，返回平铺 `[minX, minY, maxX, maxY, ...]`。
#[napi]
pub fn segment_sprite_boxes(
    data: &[u8],
    width: u32,
    height: u32,
    alpha_threshold: f64,
    merge_distance: f64,
) -> Result<Vec<i32>> {
    let (w, h) = check_rgba(data, width, height)?;
    let n = w * h;
    let mut visited = vec![0u8; n];
    let mut comps: Vec<[i32; 4]> = Vec::new();
    let mut queue: Vec<usize> = Vec::new();

    for y in 0..h {
        for x in 0..w {
            let seed = y * w + x;
            if visited[seed] != 0 || (data[seed * CHANNELS + 3] as f64) <= alpha_threshold {
                continue;
            }
            visited[seed] = 1;
            queue.clear();
            queue.push(seed);
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (x as i32, x as i32, y as i32, y as i32);
            let mut head = 0usize;
            while head < queue.len() {
                let cur = queue[head];
                head += 1;
                let cx = cur % w;
                let cy = cur / w;
                let (cxi, cyi) = (cx as i32, cy as i32);
                if cxi < min_x { min_x = cxi; }
                if cxi > max_x { max_x = cxi; }
                if cyi < min_y { min_y = cyi; }
                if cyi > max_y { max_y = cyi; }
                if cx > 0 {
                    let nb = cur - 1;
                    if visited[nb] == 0 && (data[nb * CHANNELS + 3] as f64) > alpha_threshold {
                        visited[nb] = 1;
                        queue.push(nb);
                    }
                }
                if cx + 1 < w {
                    let nb = cur + 1;
                    if visited[nb] == 0 && (data[nb * CHANNELS + 3] as f64) > alpha_threshold {
                        visited[nb] = 1;
                        queue.push(nb);
                    }
                }
                if cy > 0 {
                    let nb = cur - w;
                    if visited[nb] == 0 && (data[nb * CHANNELS + 3] as f64) > alpha_threshold {
                        visited[nb] = 1;
                        queue.push(nb);
                    }
                }
                if cy + 1 < h {
                    let nb = cur + w;
                    if visited[nb] == 0 && (data[nb * CHANNELS + 3] as f64) > alpha_threshold {
                        visited[nb] = 1;
                        queue.push(nb);
                    }
                }
            }
            comps.push([min_x, min_y, max_x, max_y]);
        }
    }

    let c_len = comps.len();
    let mut parent: Vec<usize> = (0..c_len).collect();
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        let mut root = i;
        while parent[root] != root {
            root = parent[root];
        }
        while parent[i] != i {
            let next = parent[i];
            parent[i] = root;
            i = next;
        }
        root
    }

    for i in 0..c_len {
        for j in (i + 1)..c_len {
            let a = comps[i];
            let b = comps[j];
            let dx = 0i32.max(a[0] - b[2]).max(b[0] - a[2]) as f64;
            let dy = 0i32.max(a[1] - b[3]).max(b[1] - a[3]) as f64;
            if dx.hypot(dy) <= merge_distance {
                let ra = find(&mut parent, i);
                let rb = find(&mut parent, j);
                if ra != rb {
                    parent[rb] = ra;
                }
            }
        }
    }

    let mut groups: HashMap<usize, [i32; 4]> = HashMap::new();
    for (i, c) in comps.iter().enumerate() {
        let r = find(&mut parent, i);
        groups
            .entry(r)
            .and_modify(|e| {
                e[0] = e[0].min(c[0]);
                e[1] = e[1].min(c[1]);
                e[2] = e[2].max(c[2]);
                e[3] = e[3].max(c[3]);
            })
            .or_insert(*c);
    }

    let mut merged: Vec<[i32; 4]> = groups.into_values().collect();
    merged.sort_unstable_by(|a, b| a[1].cmp(&b[1]).then_with(|| a[0].cmp(&b[0])));
    let mut flat = Vec::with_capacity(merged.len() * 4);
    for b in merged {
        flat.extend_from_slice(&b);
    }
    Ok(flat)
}

/// Sobel 边缘 / 透明 / 颜色背景区域检测，返回平铺 `[x, y, width, height, ...]`。
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn detect_sobel_regions(
    data: &[u8],
    width: u32,
    height: u32,
    max_dimension: f64,
    sobel_threshold: f64,
    min_area: u32,
    merge_distance: f64,
    alpha_threshold: f64,
) -> Result<Vec<i32>> {
    let (iw, ih) = check_rgba(data, width, height)?;
    let scale = (max_dimension / iw.max(ih) as f64).min(1.0);
    let w = (js_round(iw as f64 * scale) as usize).max(1);
    let h = (js_round(ih as f64 * scale) as usize).max(1);

    let corners = [
        0usize,
        (iw - 1) * CHANNELS,
        ((ih - 1) * iw) * CHANNELS,
        ((ih - 1) * iw + (iw - 1)) * CHANNELS,
    ];
    let mut bg = [0.0f64; 3];
    for c in 0..3 {
        bg[c] = corners.iter().map(|&idx| data[idx + c] as f64).sum::<f64>() / 4.0;
    }

    let mut gray = vec![0.0f32; w * h];
    let mut alpha = vec![0u8; w * h];
    let mut color_mask = vec![0u8; w * h];
    let mut has_transparency = false;
    let color_thresh = (sobel_threshold * 0.35).max(0.04);
    let mut color_count: usize = 0;

    for y in 0..h {
        let sy = ((y as f64 / scale).floor() as usize).min(ih - 1);
        for x in 0..w {
            let sx = ((x as f64 / scale).floor() as usize).min(iw - 1);
            let s = (sy * iw + sx) * CHANNELS;
            let t = y * w + x;
            let (r, g, b, a) = (data[s] as f64, data[s + 1] as f64, data[s + 2] as f64, data[s + 3]);
            gray[t] = ((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0) as f32;
            alpha[t] = a;
            if (a as f64) <= alpha_threshold {
                has_transparency = true;
            }
            let dr = r - bg[0];
            let dg = g - bg[1];
            let db = b - bg[2];
            let dist = (dr * dr + dg * dg + db * db).sqrt() / 441.67295593;
            if dist >= color_thresh {
                color_mask[t] = 1;
                color_count += 1;
            }
        }
    }

    let use_color_mask = !has_transparency && color_count > 0 && (color_count as f64) < (w * h) as f64 * 0.8;
    let mut mask = vec![0u8; w * h];
    if has_transparency {
        for i in 0..(w * h) {
            if (alpha[i] as f64) > alpha_threshold {
                mask[i] = 1;
            }
        }
    } else if use_color_mask {
        mask.copy_from_slice(&color_mask);
    } else {
        let sample = |x: isize, y: isize| -> f64 {
            let cx = x.clamp(0, (w - 1) as isize) as usize;
            let cy = y.clamp(0, (h - 1) as isize) as usize;
            gray[cy * w + cx] as f64
        };
        for y in 0..h {
            let yi = y as isize;
            for x in 0..w {
                let xi = x as isize;
                let gx = -sample(xi - 1, yi - 1) + sample(xi + 1, yi - 1)
                    - 2.0 * sample(xi - 1, yi)
                    + 2.0 * sample(xi + 1, yi)
                    - sample(xi - 1, yi + 1)
                    + sample(xi + 1, yi + 1);
                let gy = -sample(xi - 1, yi - 1) - 2.0 * sample(xi, yi - 1) - sample(xi + 1, yi - 1)
                    + sample(xi - 1, yi + 1)
                    + 2.0 * sample(xi, yi + 1)
                    + sample(xi + 1, yi + 1);
                if gx.hypot(gy) / 8.0 >= sobel_threshold {
                    mask[y * w + x] = 1;
                }
            }
        }
    }

    let mut visited = vec![0u8; w * h];
    let mut comps: Vec<[i32; 4]> = Vec::new();
    let mut queue: Vec<usize> = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let seed = y * w + x;
            if visited[seed] != 0 || mask[seed] == 0 {
                continue;
            }
            visited[seed] = 1;
            queue.clear();
            queue.push(seed);
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (x as i32, x as i32, y as i32, y as i32);
            let mut area: u32 = 0;
            let mut head = 0usize;
            while head < queue.len() {
                let cur = queue[head];
                head += 1;
                area += 1;
                let cx = cur % w;
                let cy = cur / w;
                let (cxi, cyi) = (cx as i32, cy as i32);
                if cxi < min_x { min_x = cxi; }
                if cxi > max_x { max_x = cxi; }
                if cyi < min_y { min_y = cyi; }
                if cyi > max_y { max_y = cyi; }
                if cx > 0 {
                    let nb = cur - 1;
                    if visited[nb] == 0 && mask[nb] != 0 { visited[nb] = 1; queue.push(nb); }
                }
                if cx + 1 < w {
                    let nb = cur + 1;
                    if visited[nb] == 0 && mask[nb] != 0 { visited[nb] = 1; queue.push(nb); }
                }
                if cy > 0 {
                    let nb = cur - w;
                    if visited[nb] == 0 && mask[nb] != 0 { visited[nb] = 1; queue.push(nb); }
                }
                if cy + 1 < h {
                    let nb = cur + w;
                    if visited[nb] == 0 && mask[nb] != 0 { visited[nb] = 1; queue.push(nb); }
                }
            }
            if area >= min_area {
                comps.push([min_x, min_y, max_x, max_y]);
            }
        }
    }

    comps.sort_unstable_by(|a, b| a[1].cmp(&b[1]).then_with(|| a[0].cmp(&b[0])));
    let mut merged: Vec<[i32; 4]> = Vec::new();
    for c in comps {
        if let Some(prev) = merged.iter_mut().find(|item| {
            let dx = 0i32.max(item[0] - c[2]).max(c[0] - item[2]) as f64;
            let dy = 0i32.max(item[1] - c[3]).max(c[1] - item[3]) as f64;
            dx <= merge_distance && dy <= merge_distance
        }) {
            prev[0] = prev[0].min(c[0]);
            prev[1] = prev[1].min(c[1]);
            prev[2] = prev[2].max(c[2]);
            prev[3] = prev[3].max(c[3]);
        } else {
            merged.push(c);
        }
    }

    let mut out = Vec::with_capacity(merged.len() * 4);
    for c in merged {
        let x = ((c[0] as f64 / scale).floor() as i32).max(0);
        let y = ((c[1] as f64 / scale).floor() as i32).max(0);
        let right = (((c[2] + 1) as f64 / scale).ceil() as i32 - 1).min(iw as i32 - 1);
        let bottom = (((c[3] + 1) as f64 / scale).ceil() as i32 - 1).min(ih as i32 - 1);
        out.push(x);
        out.push(y);
        out.push((right - x + 1).max(1));
        out.push((bottom - y + 1).max(1));
    }
    Ok(out)
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    let crc_start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(payload);
    let crc = crc32fast::hash(&out[crc_start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

#[napi]
pub fn encode_png_rgba(
    data: &[u8],
    width: u32,
    height: u32,
    compression_level: u32,
) -> Result<Buffer> {
    let (w, h) = check_rgba(data, width, height)?;
    if compression_level > 9 {
        return Err(Error::from_reason(
            "RWMOD_VISUAL_PNG_COMPRESSION_INVALID：PNG 压缩级别必须是 0..9 整数",
        ));
    }
    let row_bytes = w * CHANNELS;
    let mut scanlines = Vec::with_capacity((row_bytes + 1) * h);
    for y in 0..h {
        scanlines.push(0u8);
        scanlines.extend_from_slice(&data[y * row_bytes..(y + 1) * row_bytes]);
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::new(compression_level));
    encoder
        .write_all(&scanlines)
        .map_err(|e| Error::from_reason(format!("PNG 压缩失败：{e}")))?;
    let idat = encoder
        .finish()
        .map_err(|e| Error::from_reason(format!("PNG 压缩结束失败：{e}")))?;

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8;
    ihdr[9] = 6;

    let mut out = Vec::with_capacity(8 + 25 + 12 + idat.len() + 12);
    out.extend_from_slice(&PNG_SIGNATURE);
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &idat);
    write_png_chunk(&mut out, b"IEND", &[]);
    Ok(out.into())
}

#[napi(object)]
pub struct DecodedPng {
    pub width: u32,
    pub height: u32,
    pub data: Buffer,
}

#[inline]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let (ai, bi, ci) = (a as i32, b as i32, c as i32);
    let p = ai + bi - ci;
    let pa = (p - ai).abs();
    let pb = (p - bi).abs();
    let pc = (p - ci).abs();
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

#[napi]
pub fn decode_png_rgba(input: &[u8]) -> Result<DecodedPng> {
    if input.len() < 8 || input[0..8] != PNG_SIGNATURE {
        return Err(Error::from_reason("RWMOD_VISUAL_PNG_INVALID：PNG 签名无效"));
    }
    let mut offset = 8usize;
    let (mut width, mut height) = (0u32, 0u32);
    let (mut bit_depth, mut color_type, mut interlace) = (0u8, 0u8, 0u8);
    let mut idat = Vec::new();

    while offset + 12 <= input.len() {
        let len = u32::from_be_bytes(input[offset..offset + 4].try_into().unwrap()) as usize;
        let ctype = &input[offset + 4..offset + 8];
        let payload_start = offset + 8;
        let payload_end = payload_start.saturating_add(len);
        if payload_end + 4 > input.len() {
            return Err(Error::from_reason("RWMOD_VISUAL_PNG_INVALID：PNG chunk 越界"));
        }
        let payload = &input[payload_start..payload_end];
        if ctype == b"IHDR" {
            if len != 13 {
                return Err(Error::from_reason("RWMOD_VISUAL_PNG_INVALID：IHDR 长度无效"));
            }
            width = u32::from_be_bytes(payload[0..4].try_into().unwrap());
            height = u32::from_be_bytes(payload[4..8].try_into().unwrap());
            bit_depth = payload[8];
            color_type = payload[9];
            interlace = payload[12];
        } else if ctype == b"IDAT" {
            idat.extend_from_slice(payload);
        } else if ctype == b"IEND" {
            break;
        }
        offset = payload_end + 4;
    }

    if width < 1
        || height < 1
        || bit_depth != 8
        || interlace != 0
        || !matches!(color_type, 0 | 2 | 4 | 6)
    {
        return Err(Error::from_reason(
            "RWMOD_VISUAL_PNG_UNSUPPORTED：仅支持非隔行 8-bit 灰度/RGB/RGBA PNG",
        ));
    }
    let (w, h) = (width as usize, height as usize);
    if w > MAX_SIDE || h > MAX_SIDE {
        return Err(Error::from_reason("RWMOD_VISUAL_DIMENSION_LIMIT：图像单边不能超过 16384px"));
    }
    if w.saturating_mul(h) > MAX_PIXELS {
        return Err(Error::from_reason("RWMOD_VISUAL_PIXEL_LIMIT：图像像素不能超过 64M"));
    }

    let channels: usize = match color_type {
        6 => 4,
        4 => 2,
        2 => 3,
        _ => 1,
    };
    let row_bytes = w * channels;
    let expected_raw = h * (row_bytes + 1);
    let mut raw = Vec::with_capacity(expected_raw);
    let mut decoder = ZlibDecoder::new(idat.as_slice());
    decoder
        .read_to_end(&mut raw)
        .map_err(|e| Error::from_reason(format!("RWMOD_VISUAL_PNG_INVALID：IDAT 解压失败：{e}")))?;
    if raw.len() != expected_raw {
        return Err(Error::from_reason("RWMOD_VISUAL_PNG_INVALID：扫描线长度不匹配"));
    }

    let mut rows = vec![0u8; h * row_bytes];
    for y in 0..h {
        let src_row_start = y * (row_bytes + 1);
        let filter = raw[src_row_start];
        let src = &raw[src_row_start + 1..src_row_start + 1 + row_bytes];
        let dst_start = y * row_bytes;
        match filter {
            0 => rows[dst_start..dst_start + row_bytes].copy_from_slice(src),
            1 => {
                for x in 0..row_bytes {
                    let left = if x >= channels { rows[dst_start + x - channels] } else { 0 };
                    rows[dst_start + x] = src[x].wrapping_add(left);
                }
            }
            2 => {
                let prev_start = dst_start.saturating_sub(row_bytes);
                for x in 0..row_bytes {
                    let up = if y > 0 { rows[prev_start + x] } else { 0 };
                    rows[dst_start + x] = src[x].wrapping_add(up);
                }
            }
            3 => {
                let prev_start = dst_start.saturating_sub(row_bytes);
                for x in 0..row_bytes {
                    let left = if x >= channels { rows[dst_start + x - channels] } else { 0 };
                    let up = if y > 0 { rows[prev_start + x] } else { 0 };
                    rows[dst_start + x] = src[x].wrapping_add(((left as u16 + up as u16) >> 1) as u8);
                }
            }
            _ => {
                let prev_start = dst_start.saturating_sub(row_bytes);
                for x in 0..row_bytes {
                    let left = if x >= channels { rows[dst_start + x - channels] } else { 0 };
                    let up = if y > 0 { rows[prev_start + x] } else { 0 };
                    let up_left = if y > 0 && x >= channels {
                        rows[prev_start + x - channels]
                    } else {
                        0
                    };
                    rows[dst_start + x] = src[x].wrapping_add(paeth(left, up, up_left));
                }
            }
        }
    }

    let rgba = if color_type == 6 {
        rows
    } else {
        let mut out = vec![0u8; w * h * CHANNELS];
        match color_type {
            2 => {
                for i in 0..(w * h) {
                    let s = i * 3;
                    let d = i * 4;
                    out[d] = rows[s];
                    out[d + 1] = rows[s + 1];
                    out[d + 2] = rows[s + 2];
                    out[d + 3] = 255;
                }
            }
            4 => {
                for i in 0..(w * h) {
                    let v = rows[i * 2];
                    let d = i * 4;
                    out[d] = v;
                    out[d + 1] = v;
                    out[d + 2] = v;
                    out[d + 3] = rows[i * 2 + 1];
                }
            }
            _ => {
                for i in 0..(w * h) {
                    let v = rows[i];
                    let d = i * 4;
                    out[d] = v;
                    out[d + 1] = v;
                    out[d + 2] = v;
                    out[d + 3] = 255;
                }
            }
        }
        out
    };

    Ok(DecodedPng {
        width,
        height,
        data: rgba.into(),
    })
}

#[napi(object)]
pub struct NativeTexture {
    pub width: u32,
    pub height: u32,
    pub data: Buffer,
}

#[napi(object)]
pub struct Pseudo3dNativeResult {
    /// 已排序的体素键数组（每项 4 字节 LE u32）
    pub keys: Buffer,
    /// 对应体素打包 RGBA（每项 4 字节 LE u32: (r<<24)|(g<<16)|(b<<8)|a）
    pub values: Buffer,
    pub sample_count: u32,
    pub voxel_count: u32,
    /// 按 orderedLayers 顺序平铺的 resolution 帧 RGBA（每帧 res*res*4 字节）
    pub frames_rgba: Buffer,
    /// 最终图集 RGBA（columns*res × rows*res × 4 字节）
    pub atlas_rgba: Buffer,
    pub columns: u32,
    pub rows: u32,
}

#[inline]
fn sample_texture(tex: &NativeTexture, u: f64, v: f64) -> [u8; 4] {
    let tw = tex.width as usize;
    let th = tex.height as usize;
    let wu = ((u % 1.0) + 1.0) % 1.0;
    let wv = ((v % 1.0) + 1.0) % 1.0;
    let x = ((wu * tw as f64).floor() as usize).min(tw - 1);
    let y = (((1.0 - wv) * th as f64).floor() as usize).min(th - 1);
    let off = (y * tw + x) * 4;
    let d = tex.data.as_ref();
    [d[off], d[off + 1], d[off + 2], d[off + 3]]
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn shade_triangle(
    vc: &[u8; 12],
    mc: &[u8; 4],
    has_uv: bool,
    uvs: &[f64; 6],
    tex: Option<&NativeTexture>,
    w0: f64,
    w1: f64,
    w2: f64,
) -> [u8; 4] {
    let mut interp = [0.0f64; 4];
    for c in 0..4 {
        interp[c] = js_round(
            vc[c] as f64 * w0 + vc[4 + c] as f64 * w1 + vc[8 + c] as f64 * w2,
        );
    }
    let sampled = if let (true, Some(t)) = (has_uv, tex) {
        let u = uvs[0] * w0 + uvs[2] * w1 + uvs[4] * w2;
        let v = uvs[1] * w0 + uvs[3] * w1 + uvs[5] * w2;
        sample_texture(t, u, v)
    } else {
        [255, 255, 255, 255]
    };
    let mut out = [0u8; 4];
    for c in 0..4 {
        out[c] = js_round(mc[c] as f64 * interp[c] * sampled[c] as f64 / (255.0 * 255.0))
            .clamp(0.0, 255.0) as u8;
    }
    out
}

#[inline]
fn pack_rgba(c: [u8; 4]) -> u32 {
    ((c[0] as u32) << 24) | ((c[1] as u32) << 16) | ((c[2] as u32) << 8) | (c[3] as u32)
}

/// 一步完成三轴体素光栅化、切片渲染（含旋转/翻转/反序）与图集拼接。
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn voxelize_and_render_pseudo3d(
    positions: Float64Array,
    uvs: Float64Array,
    has_uv: Uint8Array,
    vcolors: Uint8Array,
    mcolors: Uint8Array,
    mtex: Int32Array,
    textures: Vec<NativeTexture>,
    resolution: u32,
    axis: String,
    rotation: u32,
    flip_horizontal: bool,
    flip_vertical: bool,
    reverse: bool,
    max_samples: u32,
) -> Result<Pseudo3dNativeResult> {
    let tri_count = positions.len() / 9;
    let res = resolution as usize;
    let res_f = (res - 1) as f64;
    let pos = positions.as_ref();
    let uv_slice = uvs.as_ref();
    let has_uv_slice = has_uv.as_ref();
    let vc_slice = vcolors.as_ref();
    let mc_slice = mcolors.as_ref();
    let mt_slice = mtex.as_ref();

    // 第一遍统计总采样预算（与 TS 保持相同超限错误码）
    let mut sample_count: u64 = 0;
    for t in 0..tri_count {
        let p = &pos[t * 9..t * 9 + 9];
        let v0 = [p[0], p[1], p[2]];
        let v1 = [p[3], p[4], p[5]];
        let v2 = [p[6], p[7], p[8]];
        for ax in 0..3 {
            let (a, b, c) = match ax {
                0 => ([v0[1], v0[2]], [v1[1], v1[2]], [v2[1], v2[2]]),
                1 => ([v0[0], v0[2]], [v1[0], v1[2]], [v2[0], v2[2]]),
                _ => ([v0[0], v0[1]], [v1[0], v1[1]], [v2[0], v2[1]]),
            };
            let denom = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
            if denom.abs() < 1e-9 {
                continue;
            }
            let min_u = a[0].min(b[0]).min(c[0]).floor().max(0.0) as isize;
            let max_u = a[0].max(b[0]).max(c[0]).ceil().min(res_f) as isize;
            let min_v = a[1].min(b[1]).min(c[1]).floor().max(0.0) as isize;
            let max_v = a[1].max(b[1]).max(c[1]).ceil().min(res_f) as isize;
            if max_u >= min_u && max_v >= min_v {
                sample_count += (max_u - min_u + 1) as u64 * (max_v - min_v + 1) as u64;
                if sample_count > max_samples as u64 {
                    return Err(Error::from_reason(
                        "RWMOD_VISUAL_PSEUDO3D_SAMPLE_LIMIT：三轴体素采样不能超过 64M",
                    ));
                }
            }
        }
    }

    let volume = res.saturating_mul(res).saturating_mul(res);
    let use_dense = volume <= MAX_PIXELS && (sample_count as usize).saturating_mul(8) >= volume;
    let mut dense = if use_dense { vec![0u32; volume] } else { Vec::new() };
    let mut sparse: HashMap<u32, u32> = if use_dense {
        HashMap::new()
    } else {
        HashMap::with_capacity((sample_count as usize / 2).min(1_048_576))
    };

    let mut set_voxel = |xv: f64, yv: f64, zv: f64, rgba: [u8; 4]| {
        if rgba[3] == 0 {
            return;
        }
        let x = js_round(xv).clamp(0.0, res_f) as usize;
        let y = js_round(yv).clamp(0.0, res_f) as usize;
        let z = js_round(zv).clamp(0.0, res_f) as usize;
        let key = x + res * (y + res * z);
        let val = pack_rgba(rgba);
        if use_dense {
            let cur = dense[key];
            if (val & 255) >= (cur & 255) {
                dense[key] = val;
            }
        } else {
            let k32 = key as u32;
            match sparse.get_mut(&k32) {
                Some(cur) => {
                    if (val & 255) >= (*cur & 255) {
                        *cur = val;
                    }
                }
                None => {
                    sparse.insert(k32, val);
                }
            }
        }
    };

    for t in 0..tri_count {
        let p = &pos[t * 9..t * 9 + 9];
        let v0 = [p[0], p[1], p[2]];
        let v1 = [p[3], p[4], p[5]];
        let v2 = [p[6], p[7], p[8]];
        let vc: [u8; 12] = vc_slice[t * 12..t * 12 + 12].try_into().unwrap();
        let mc: [u8; 4] = mc_slice[t * 4..t * 4 + 4].try_into().unwrap();
        let huv = has_uv_slice[t] != 0;
        let tuv: [f64; 6] = uv_slice[t * 6..t * 6 + 6].try_into().unwrap();
        let tex_idx = mt_slice[t];
        let tex = if tex_idx >= 0 {
            textures.get(tex_idx as usize)
        } else {
            None
        };

        set_voxel(v0[0], v0[1], v0[2], shade_triangle(&vc, &mc, huv, &tuv, tex, 1.0, 0.0, 0.0));
        set_voxel(v1[0], v1[1], v1[2], shade_triangle(&vc, &mc, huv, &tuv, tex, 0.0, 1.0, 0.0));
        set_voxel(v2[0], v2[1], v2[2], shade_triangle(&vc, &mc, huv, &tuv, tex, 0.0, 0.0, 1.0));

        for ax in 0..3 {
            let (a, b, c) = match ax {
                0 => ([v0[1], v0[2], v0[0]], [v1[1], v1[2], v1[0]], [v2[1], v2[2], v2[0]]),
                1 => ([v0[0], v0[2], v0[1]], [v1[0], v1[2], v1[1]], [v2[0], v2[2], v2[1]]),
                _ => ([v0[0], v0[1], v0[2]], [v1[0], v1[1], v1[2]], [v2[0], v2[1], v2[2]]),
            };
            let denom = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
            if denom.abs() < 1e-9 {
                continue;
            }
            let inv_denom = 1.0 / denom;
            let min_u = a[0].min(b[0]).min(c[0]).floor().max(0.0) as usize;
            let max_u = a[0].max(b[0]).max(c[0]).ceil().min(res_f) as usize;
            let min_v = a[1].min(b[1]).min(c[1]).floor().max(0.0) as usize;
            let max_v = a[1].max(b[1]).max(c[1]).ceil().min(res_f) as usize;

            let by_cy = b[1] - c[1];
            let cx_bx = c[0] - b[0];
            let cy_ay = c[1] - a[1];
            let ax_cx = a[0] - c[0];

            for v in min_v..=max_v {
                let vf = v as f64 - c[1];
                for u in min_u..=max_u {
                    let uf = u as f64 - c[0];
                    let w0 = (by_cy * uf + cx_bx * vf) * inv_denom;
                    let w1 = (cy_ay * uf + ax_cx * vf) * inv_denom;
                    let w2 = 1.0 - w0 - w1;
                    if w0 < -1e-7 || w1 < -1e-7 || w2 < -1e-7 {
                        continue;
                    }
                    let depth = w0 * a[2] + w1 * b[2] + w2 * c[2];
                    let rgba = shade_triangle(&vc, &mc, huv, &tuv, tex, w0, w1, w2);
                    match ax {
                        0 => set_voxel(depth, u as f64, v as f64, rgba),
                        1 => set_voxel(u as f64, depth, v as f64, rgba),
                        _ => set_voxel(u as f64, v as f64, depth, rgba),
                    }
                }
            }
        }
    }

    let mut entries: Vec<(u32, u32)> = if use_dense {
        dense
            .into_iter()
            .enumerate()
            .filter_map(|(k, v)| if v != 0 { Some((k as u32, v)) } else { None })
            .collect()
    } else {
        let mut v: Vec<(u32, u32)> = sparse.into_iter().collect();
        v.sort_unstable_by_key(|&(k, _)| k);
        v
    };

    if entries.is_empty() {
        return Err(Error::from_reason("RWMOD_VISUAL_PSEUDO3D_MODEL_EMPTY：模型没有可见体素"));
    }

    // 渲染每层切片并应用旋转与翻转
    let axis_id: u8 = match axis.as_str() {
        "x" => 0,
        "y" => 1,
        _ => 2,
    };
    let frame_bytes = res * res * CHANNELS;
    let mut raw_layers = vec![0u8; res * frame_bytes];
    for &(key, packed) in &entries {
        let k = key as usize;
        let x = k % res;
        let yz = k / res;
        let y = yz % res;
        let z = yz / res;
        let (layer, horiz, vert) = match axis_id {
            0 => (x, y, z),
            1 => (y, x, z),
            _ => (z, x, y),
        };
        let off = layer * frame_bytes + ((res - 1 - vert) * res + horiz) * CHANNELS;
        raw_layers[off] = ((packed >> 24) & 255) as u8;
        raw_layers[off + 1] = ((packed >> 16) & 255) as u8;
        raw_layers[off + 2] = ((packed >> 8) & 255) as u8;
        raw_layers[off + 3] = (packed & 255) as u8;
    }

    let columns = (res as f64).sqrt().ceil() as usize;
    let rows = (res + columns - 1) / columns;
    let atlas_w = columns * res;
    let atlas_h = rows * res;
    let mut frames_rgba = vec![0u8; res * frame_bytes];
    let mut atlas_rgba = vec![0u8; atlas_w * atlas_h * CHANNELS];

    for out_idx in 0..res {
        let layer = if reverse { res - 1 - out_idx } else { out_idx };
        let src_slice = &raw_layers[layer * frame_bytes..(layer + 1) * frame_bytes];
        let mut frame = if rotation == 0 {
            src_slice.to_vec()
        } else {
            let mut rot = vec![0u8; frame_bytes];
            match rotation {
                90 => {
                    for y in 0..res {
                        let tx = res - y - 1;
                        for x in 0..res {
                            let s = (y * res + x) * 4;
                            let d = (x * res + tx) * 4;
                            rot[d..d + 4].copy_from_slice(&src_slice[s..s + 4]);
                        }
                    }
                }
                180 => {
                    let tot = res * res;
                    for i in 0..tot {
                        let s = i * 4;
                        let d = (tot - 1 - i) * 4;
                        rot[d..d + 4].copy_from_slice(&src_slice[s..s + 4]);
                    }
                }
                270 => {
                    for y in 0..res {
                        for x in 0..res {
                            let s = (y * res + x) * 4;
                            let d = ((res - x - 1) * res + y) * 4;
                            rot[d..d + 4].copy_from_slice(&src_slice[s..s + 4]);
                        }
                    }
                }
                _ => rot.copy_from_slice(src_slice),
            }
            rot
        };

        if flip_horizontal {
            for y in 0..res {
                let row = &mut frame[y * res * 4..(y + 1) * res * 4];
                for x in 0..(res / 2) {
                    let a = x * 4;
                    let b = (res - 1 - x) * 4;
                    for c in 0..4 {
                        row.swap(a + c, b + c);
                    }
                }
            }
        }
        if flip_vertical {
            let row_bytes = res * 4;
            for y in 0..(res / 2) {
                let top = y * row_bytes;
                let bot = (res - 1 - y) * row_bytes;
                let (left, right) = frame.split_at_mut(bot);
                left[top..top + row_bytes].swap_with_slice(&mut right[0..row_bytes]);
            }
        }

        frames_rgba[out_idx * frame_bytes..(out_idx + 1) * frame_bytes].copy_from_slice(&frame);

        let origin_x = (out_idx % columns) * res;
        let origin_y = (out_idx / columns) * res;
        let row_bytes = res * 4;
        for y in 0..res {
            let s = y * row_bytes;
            let d = ((origin_y + y) * atlas_w + origin_x) * 4;
            atlas_rgba[d..d + row_bytes].copy_from_slice(&frame[s..s + row_bytes]);
        }
    }

    let voxel_count = entries.len() as u32;
    let mut keys_bytes = Vec::with_capacity(entries.len() * 4);
    let mut values_bytes = Vec::with_capacity(entries.len() * 4);
    for (k, v) in entries.drain(..) {
        keys_bytes.extend_from_slice(&k.to_le_bytes());
        values_bytes.extend_from_slice(&v.to_le_bytes());
    }

    Ok(Pseudo3dNativeResult {
        keys: keys_bytes.into(),
        values: values_bytes.into(),
        sample_count: sample_count as u32,
        voxel_count,
        frames_rgba: frames_rgba.into(),
        atlas_rgba: atlas_rgba.into(),
        columns: columns as u32,
        rows: rows as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_roundtrip_and_pixel_ops() {
        let mut data = vec![0u8; 4 * 4 * 4];
        for y in 0..4 {
            for x in 0..4 {
                let i = (y * 4 + x) * 4;
                data[i] = (x * 60) as u8;
                data[i + 1] = (y * 60) as u8;
                data[i + 2] = 128;
                data[i + 3] = 255;
            }
        }
        let png = encode_png_rgba(&data, 4, 4, 6).unwrap();
        let decoded = decode_png_rgba(png.as_ref()).unwrap();
        assert_eq!(decoded.width, 4);
        assert_eq!(decoded.height, 4);
        assert_eq!(decoded.data.as_ref(), data.as_slice());

        let rotated = rotate_rgba(&data, 4, 4, 90).unwrap();
        let rotated_back = rotate_rgba(rotated.as_ref(), 4, 4, 270).unwrap();
        assert_eq!(rotated_back.as_ref(), data.as_slice());

        let smooth = resize_rgba_smooth(&data, 4, 4, 8, 8).unwrap();
        assert_eq!(smooth.len(), 8 * 8 * 4);
    }
}
