//! Marks drawn on an attached image before it is sent, and their rasterizer. The editor previews
//! the same [`Prim`]s that [`paint`] burns into the pixels, so what is shown is what is sent.
//! Coordinates are image pixels. `std` only.

pub const RED: [u8; 3] = [229, 72, 77];
pub const BLACK: [u8; 3] = [0, 0, 0];
pub const WHITE: [u8; 3] = [255, 255, 255];

/// A blackout smaller than this on either side is a stray click.
const MIN_BLACKOUT: f32 = 4.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tool {
    Pen,
    Number,
    Blackout,
}

#[derive(Clone, PartialEq, Debug)]
pub enum Mark {
    Pen(Vec<[f32; 2]>),
    /// Numbered by its position among the number marks.
    Number([f32; 2]),
    Blackout { from: [f32; 2], to: [f32; 2] },
}

#[derive(Clone, PartialEq, Debug)]
pub enum Prim {
    Stroke { points: Vec<[f32; 2]>, width: f32, color: [u8; 3] },
    Disc { center: [f32; 2], radius: f32, color: [u8; 3] },
    /// `x, y, w, h`.
    Rect { rect: [f32; 4], color: [u8; 3] },
}

fn long_side(size: [u32; 2]) -> f32 {
    size[0].max(size[1]) as f32
}

fn pen_width(size: [u32; 2]) -> f32 {
    (long_side(size) / 300.0).max(3.0)
}

fn marker_radius(size: [u32; 2]) -> f32 {
    (long_side(size) / 60.0).max(12.0)
}

pub fn press(marks: &mut Vec<Mark>, tool: Tool, at: [f32; 2]) {
    match tool {
        Tool::Pen => marks.push(Mark::Pen(vec![at])),
        Tool::Blackout => marks.push(Mark::Blackout { from: at, to: at }),
        Tool::Number => {}
    }
}

pub fn moved(marks: &mut Vec<Mark>, tool: Tool, at: [f32; 2], size: [u32; 2]) {
    match (tool, marks.last_mut()) {
        (Tool::Pen, Some(Mark::Pen(points))) => {
            let step = pen_width(size) / 4.0;
            if points.last().is_none_or(|last| (at[0] - last[0]).hypot(at[1] - last[1]) > step) {
                points.push(at);
            }
        }
        (Tool::Blackout, Some(Mark::Blackout { to, .. })) => *to = at,
        _ => {}
    }
}

pub fn release(marks: &mut Vec<Mark>, tool: Tool, at: [f32; 2], cancelled: bool) {
    match tool {
        Tool::Number => {
            if !cancelled {
                marks.push(Mark::Number(at));
            }
        }
        Tool::Pen => {
            if cancelled && matches!(marks.last(), Some(Mark::Pen(_))) {
                marks.pop();
            }
        }
        Tool::Blackout => {
            if let Some(Mark::Blackout { from, to }) = marks.last_mut() {
                *to = at;
                if cancelled || (to[0] - from[0]).abs() < MIN_BLACKOUT || (to[1] - from[1]).abs() < MIN_BLACKOUT {
                    marks.pop();
                }
            }
        }
    }
}

/// Each digit's polylines in a 4 by 6 cell, origin top left.
const DIGITS: [&[&[[f32; 2]]]; 10] = [
    &[&[[0., 0.], [4., 0.], [4., 6.], [0., 6.], [0., 0.]]],
    &[&[[1., 1.], [2., 0.], [2., 6.]]],
    &[&[[0., 0.], [4., 0.], [4., 3.], [0., 3.], [0., 6.], [4., 6.]]],
    &[&[[0., 0.], [4., 0.], [4., 6.], [0., 6.]], &[[0., 3.], [4., 3.]]],
    &[&[[0., 0.], [0., 3.], [4., 3.]], &[[4., 0.], [4., 6.]]],
    &[&[[4., 0.], [0., 0.], [0., 3.], [4., 3.], [4., 6.], [0., 6.]]],
    &[&[[4., 0.], [0., 0.], [0., 6.], [4., 6.], [4., 3.], [0., 3.]]],
    &[&[[0., 0.], [4., 0.], [1.5, 6.]]],
    &[&[[0., 0.], [4., 0.], [4., 6.], [0., 6.], [0., 0.]], &[[0., 3.], [4., 3.]]],
    &[&[[4., 3.], [0., 3.], [0., 0.], [4., 0.], [4., 6.], [0., 6.]]],
];

fn marker(out: &mut Vec<Prim>, n: u32, at: [f32; 2], r: f32) {
    out.push(Prim::Disc { center: at, radius: r * 1.12, color: WHITE });
    out.push(Prim::Disc { center: at, radius: r, color: RED });
    let text = n.to_string();
    let unit = r * 1.1 / 6.0;
    let width = (r * 0.18).max(1.5);
    let mut left = at[0] - (4 + 5 * (text.len() - 1)) as f32 * unit / 2.0;
    let top = at[1] - 3.0 * unit;
    for digit in text.bytes() {
        for line in DIGITS[usize::from(digit - b'0')] {
            let points = line.iter().map(|p| [left + p[0] * unit, top + p[1] * unit]).collect();
            out.push(Prim::Stroke { points, width, color: WHITE });
        }
        left += 5.0 * unit;
    }
}

pub fn prims(marks: &[Mark], size: [u32; 2]) -> Vec<Prim> {
    let width = pen_width(size);
    let mut out = Vec::with_capacity(marks.len());
    let mut number = 0;
    for mark in marks {
        match mark {
            Mark::Pen(points) => out.push(Prim::Stroke { points: points.clone(), width, color: RED }),
            Mark::Blackout { from, to } => {
                let (x, y) = (from[0].min(to[0]), from[1].min(to[1]));
                let rect = [x, y, from[0].max(to[0]) - x, from[1].max(to[1]) - y];
                out.push(Prim::Rect { rect, color: BLACK });
            }
            Mark::Number(at) => {
                number += 1;
                marker(&mut out, number, *at, marker_radius(size));
            }
        }
    }
    out
}

/// The pixel indices `lo..hi` touches, clipped to `0..n`.
fn span(lo: f32, hi: f32, n: usize) -> std::ops::Range<usize> {
    let start = (lo.floor().max(0.0) as usize).min(n);
    let end = (hi.ceil().max(0.0) as usize).min(n);
    start..end.max(start)
}

fn blend(px: &mut [u8], color: [u8; 3], a: u32) {
    for (dst, src) in px.iter_mut().zip(color) {
        *dst = ((u32::from(*dst) * (255 - a) + u32::from(src) * a + 127) / 255) as u8;
    }
    let alpha = u32::from(px[3]);
    px[3] = (alpha + (255 - alpha) * a / 255) as u8;
}

/// Distance from `p` to the segment `a`..`b`.
fn distance(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> f32 {
    let ab = [b[0] - a[0], b[1] - a[1]];
    let ap = [p[0] - a[0], p[1] - a[1]];
    let len = ab[0] * ab[0] + ab[1] * ab[1];
    let t = if len > 0.0 { ((ap[0] * ab[0] + ap[1] * ab[1]) / len).clamp(0.0, 1.0) } else { 0.0 };
    (ap[0] - ab[0] * t).hypot(ap[1] - ab[1] * t)
}

/// Round-capped polyline; one point is a disc. Coverage is gathered first so that overlapping
/// segments composite once.
fn stroke(rgba: &mut [u8], size: [usize; 2], points: &[[f32; 2]], width: f32, color: [u8; 3], mask: &mut Vec<u8>) {
    let Some(&first) = points.first() else { return };
    let half = width / 2.0;
    let grow = half + 1.0;
    let (mut lo, mut hi) = (first, first);
    for p in points {
        lo = [lo[0].min(p[0]), lo[1].min(p[1])];
        hi = [hi[0].max(p[0]), hi[1].max(p[1])];
    }
    let xs = span(lo[0] - grow, hi[0] + grow, size[0]);
    let ys = span(lo[1] - grow, hi[1] + grow, size[1]);
    if xs.is_empty() || ys.is_empty() {
        return;
    }
    mask.clear();
    mask.resize(xs.len() * ys.len(), 0);
    for i in 0..points.len().saturating_sub(1).max(1) {
        let a = points[i];
        let b = points.get(i + 1).copied().unwrap_or(a);
        for y in span(a[1].min(b[1]) - grow, a[1].max(b[1]) + grow, size[1]) {
            for x in span(a[0].min(b[0]) - grow, a[0].max(b[0]) + grow, size[0]) {
                let cover = (half - distance([x as f32 + 0.5, y as f32 + 0.5], a, b) + 0.5).clamp(0.0, 1.0);
                let cell = &mut mask[(y - ys.start) * xs.len() + (x - xs.start)];
                *cell = (*cell).max((cover * 255.0).round() as u8);
            }
        }
    }
    for (row, y) in ys.enumerate() {
        for (col, x) in xs.clone().enumerate() {
            let a = mask[row * xs.len() + col];
            if a > 0 {
                let at = (y * size[0] + x) * 4;
                blend(&mut rgba[at..at + 4], color, u32::from(a));
            }
        }
    }
}

/// Burns `prims` into straight-alpha RGBA8 pixels, rows top first.
pub fn paint(rgba: &mut [u8], size: [u32; 2], prims: &[Prim]) {
    let size = size.map(|v| v as usize);
    if rgba.len() != size[0] * size[1] * 4 {
        return;
    }
    let mut mask = Vec::new();
    for prim in prims {
        match prim {
            Prim::Stroke { points, width, color } => stroke(rgba, size, points, *width, *color, &mut mask),
            Prim::Disc { center, radius, color } => {
                stroke(rgba, size, std::slice::from_ref(center), radius * 2.0, *color, &mut mask);
            }
            // Hard edges rounded outward: a blackout never leaves a covered pixel showing.
            Prim::Rect { rect: [x, y, w, h], color } => {
                for row in span(*y, y + h, size[1]) {
                    for col in span(*x, x + w, size[0]) {
                        let at = (row * size[0] + col) * 4;
                        blend(&mut rgba[at..at + 4], *color, 255);
                    }
                }
            }
        }
    }
}
