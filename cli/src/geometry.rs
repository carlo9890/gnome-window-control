// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
//! Workarea-relative geometry: the `place` tokens, the `tile` grid, and the
//! centring formula `center` shares with `place center`.
//!
//! All arithmetic is integer and truncating, the same as the shell arithmetic
//! it replaces, so the pixel results are identical.

use crate::fail::{Fail, Result};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Axis {
    X,
    Y,
}

/// A workarea or window rectangle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

/// The `(iiii)` shape every rectangle crosses the bus in.
impl From<(i32, i32, i32, i32)> for Rect {
    fn from((x, y, width, height): (i32, i32, i32, i32)) -> Self {
        Rect {
            x: i64::from(x),
            y: i64::from(y),
            width: i64::from(width),
            height: i64::from(height),
        }
    }
}

/// The largest position and the largest size of a frame request, in pixels: a
/// position is from `-FRAME_LIMIT` to `FRAME_LIMIT`, a size from 1 to
/// `FRAME_LIMIT`. The extension refuses a value outside it, as FRAME_LIMIT in
/// rules-format.js says, so wctl refuses it first. `frame_limit` in
/// `tests/vectors/rules-spec.json` holds the value and says why this one.
pub const FRAME_LIMIT: i32 = 1_000_000;

/// `^[1-9][0-9]*$`: the shape every positive count in the grammar takes.
pub fn is_positive_integer(token: &str) -> bool {
    let mut chars = token.chars();
    matches!(chars.next(), Some('1'..='9')) && chars.all(|c| c.is_ascii_digit())
}

/// An optionally negative run of digits.
pub fn is_integer(token: &str) -> bool {
    let digits = token.strip_prefix('-').unwrap_or(token);
    !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit())
}

/// A frame position in pixels: an integer from `-FRAME_LIMIT` to
/// `FRAME_LIMIT`.
pub fn frame_position(token: &str) -> Option<i32> {
    if !is_integer(token) {
        return None;
    }
    token
        .parse()
        .ok()
        .filter(|value| (-FRAME_LIMIT..=FRAME_LIMIT).contains(value))
}

/// A frame size in pixels: an integer from 1 to `FRAME_LIMIT`.
pub fn frame_size(token: &str) -> Option<i32> {
    if !is_positive_integer(token) {
        return None;
    }
    token.parse().ok().filter(|value| *value <= FRAME_LIMIT)
}

/// A WIDTH/HEIGHT token, parsed without a workarea.
enum SizeToken {
    Pixels(i64),
    Percent(i64),
}

/// An X/Y token, parsed without a workarea.
enum PositionToken {
    Pixels(i64),
    Start,
    Center,
    End,
}

fn invalid_size(token: &str, label: &str) -> Fail {
    Fail::error(format!(
        "Invalid {label}: {token}. Use a positive number or percentage like 50%"
    ))
}

fn zero_pixels(token: &str, label: &str) -> Fail {
    Fail::error(format!("{label} percentage resolves to 0 pixels: {token}"))
}

/// A literal is bounded to `FRAME_LIMIT`: a value the extension would refuse
/// must not be reported as requested. The number of a percentage is bounded
/// to i32, so its product with a workarea size fits i64.
///
/// 0% is refused here, because it resolves to 0 pixels on every workarea.
fn parse_place_size(token: &str, label: &str) -> Result<SizeToken> {
    if let Some(value) = frame_size(token) {
        return Ok(SizeToken::Pixels(i64::from(value)));
    }

    if let Some(percent) = token.strip_suffix('%') {
        if !percent.is_empty() && percent.chars().all(|c| c.is_ascii_digit()) {
            match percent.parse::<i32>() {
                Ok(0) => return Err(zero_pixels(token, label)),
                Ok(percent) => return Ok(SizeToken::Percent(i64::from(percent))),
                Err(_) => {}
            }
        }
    }

    Err(invalid_size(token, label))
}

fn parse_place_position(token: &str, axis: Axis) -> Result<PositionToken> {
    if let Some(value) = frame_position(token) {
        return Ok(PositionToken::Pixels(i64::from(value)));
    }

    match (axis, token) {
        (Axis::X, "left") | (Axis::Y, "top") => Ok(PositionToken::Start),
        (_, "center") => Ok(PositionToken::Center),
        (Axis::X, "right") | (Axis::Y, "bottom") => Ok(PositionToken::End),
        (Axis::X, _) => Err(Fail::error(format!(
            "Invalid X position: {token}. Use a number or left|center|right"
        ))),
        (Axis::Y, _) => Err(Fail::error(format!(
            "Invalid Y position: {token}. Use a number or top|center|bottom"
        ))),
    }
}

/// Resolve a WIDTH/HEIGHT token: absolute pixels, or a percentage of the
/// workarea. A percentage above 100 is allowed, but one that floors to zero
/// pixels or resolves above `FRAME_LIMIT` is refused.
pub fn resolve_place_size(token: &str, base_size: i64, label: &str) -> Result<i64> {
    match parse_place_size(token, label)? {
        SizeToken::Pixels(value) => Ok(value),
        SizeToken::Percent(percent) => {
            // Both factors fit i32, so the product fits i64.
            let value = base_size * percent / 100;
            if value <= 0 {
                Err(zero_pixels(token, label))
            } else if value > i64::from(FRAME_LIMIT) {
                Err(invalid_size(token, label))
            } else {
                Ok(value)
            }
        }
    }
}

/// Resolve an X/Y token: absolute pixels, or an alignment keyword resolved
/// against the workarea and the window's own size.
pub fn resolve_place_position(
    token: &str,
    axis: Axis,
    workarea_pos: i64,
    workarea_size: i64,
    window_size: i64,
) -> Result<i64> {
    Ok(match parse_place_position(token, axis)? {
        PositionToken::Pixels(value) => value,
        PositionToken::Start => workarea_pos,
        PositionToken::Center => centered(workarea_pos, workarea_size, window_size),
        PositionToken::End => workarea_pos + workarea_size - window_size,
    })
}

/// The one centring formula: the `center` token of `place`, `wctl center` and a
/// rule's `center` all use it. Integer division cuts toward zero, as `trunc`
/// does in centerRect in rules-format.js.
fn centered(workarea_pos: i64, workarea_size: i64, window_size: i64) -> i64 {
    workarea_pos + (workarea_size - window_size) / 2
}

/// A `center` axis: `h` or `horizontal`, `v` or `vertical`, `both` or empty.
pub fn parse_center_axis(token: &str) -> Result<&'static str> {
    match token {
        "h" | "horizontal" => Ok("horizontal"),
        "v" | "vertical" => Ok("vertical"),
        "both" | "" => Ok("both"),
        other => Err(Fail::error(format!(
            "Invalid axis: {other}. Must be 'horizontal', 'vertical', or 'both'"
        ))),
    }
}

/// Centre `frame` in `workarea` on `axis`, a value `parse_center_axis`
/// returns, keeping the frame's size and its coordinate on the other axis.
pub fn center_rect(axis: &str, frame: Rect, workarea: Rect) -> Rect {
    let horizontal = axis == "horizontal" || axis == "both";
    let vertical = axis == "vertical" || axis == "both";
    Rect {
        x: if horizontal {
            centered(workarea.x, workarea.width, frame.width)
        } else {
            frame.x
        },
        y: if vertical {
            centered(workarea.y, workarea.height, frame.height)
        } else {
            frame.y
        },
        width: frame.width,
        height: frame.height,
    }
}

/// Check the syntax of the four `place` tokens without a workarea, so a
/// command refuses a typo before it calls the bus. `resolve_place_rect` runs
/// this first too, so every caller reports the same token first.
pub fn check_place_tokens(tokens: [&str; 4]) -> Result<()> {
    parse_place_size(tokens[2], "WIDTH")?;
    parse_place_size(tokens[3], "HEIGHT")?;
    parse_place_position(tokens[0], Axis::X)?;
    parse_place_position(tokens[1], Axis::Y)?;
    Ok(())
}

/// Resolve the four `place` tokens against a workarea, in the order the sizes
/// have to be known before the alignment keywords can use them.
///
/// The one implementation of that arithmetic: `place` applies the result and
/// `resolve-place` only reports it, so the two cannot disagree.
pub fn resolve_place_rect(tokens: [&str; 4], workarea: Rect) -> Result<Rect> {
    check_place_tokens(tokens)?;
    let width = resolve_place_size(tokens[2], workarea.width, "WIDTH")?;
    let height = resolve_place_size(tokens[3], workarea.height, "HEIGHT")?;
    let x = resolve_place_position(tokens[0], Axis::X, workarea.x, workarea.width, width)?;
    let y = resolve_place_position(tokens[1], Axis::Y, workarea.y, workarea.height, height)?;
    Ok(Rect {
        x,
        y,
        width,
        height,
    })
}

pub const TILE_USAGE: &str = "Valid positions:
  top-left, top-center, top-right
  left, center, right
  bottom-left, bottom-center, bottom-right
  wide-left, wide-right";

/// The tile positions, in grid order: the names `TILE_USAGE` lists and
/// `tile_cells` accepts, pinned to both by a unit test. `wctl rules check`
/// names them in this order in its message.
pub const TILE_POSITIONS: [&str; 11] = [
    "top-left",
    "top-center",
    "top-right",
    "left",
    "center",
    "right",
    "bottom-left",
    "bottom-center",
    "bottom-right",
    "wide-left",
    "wide-right",
];

/// A span of the 4x2 tile grid: (start_col, end_col, start_row, end_row).
pub type TileCells = (i64, i64, i64, i64);

/// Map a tile position keyword to its grid cells. Pure, so a command can
/// refuse a bad keyword before it has fetched the workarea.
pub fn tile_cells(position: &str) -> Result<TileCells> {
    match position {
        "top-left" => Ok((0, 0, 0, 0)),
        "top-center" => Ok((1, 2, 0, 0)),
        "top-right" => Ok((3, 3, 0, 0)),
        "left" => Ok((0, 0, 0, 1)),
        "center" => Ok((1, 2, 0, 1)),
        "right" => Ok((3, 3, 0, 1)),
        "bottom-left" => Ok((0, 0, 1, 1)),
        "bottom-center" => Ok((1, 2, 1, 1)),
        "bottom-right" => Ok((3, 3, 1, 1)),
        // Three columns of four, full height.
        "wide-left" => Ok((0, 2, 0, 1)),
        "wide-right" => Ok((1, 3, 0, 1)),
        _ => Err(Fail::error(format!(
            "Invalid position: {position}\n{TILE_USAGE}"
        ))),
    }
}

/// Resolve grid cells into pixels.
///
/// Cell size floors, so a workarea width that is not divisible by four leaves a
/// remainder at the right edge instead of stretching the last column.
pub fn tile_rect(cells: TileCells, workarea: Rect) -> Rect {
    let (start_col, end_col, start_row, end_row) = cells;
    let cell_w = workarea.width / 4;
    let cell_h = workarea.height / 2;
    Rect {
        x: workarea.x + cell_w * start_col,
        y: workarea.y + cell_h * start_row,
        width: cell_w * (end_col - start_col + 1),
        height: cell_h * (end_row - start_row + 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve_tile_geometry(position: &str, workarea: Rect) -> Result<Rect> {
        Ok(tile_rect(tile_cells(position)?, workarea))
    }

    // Expected values are hardcoded known-good results, not recomputed from the
    // implementation's own formula.

    #[test]
    fn place_size_literal_and_percentage() {
        assert_eq!(resolve_place_size("800", 1920, "Width").unwrap(), 800);
        assert_eq!(resolve_place_size("50%", 1920, "Width").unwrap(), 960);
        assert_eq!(resolve_place_size("100%", 1080, "Height").unwrap(), 1080);
        assert_eq!(resolve_place_size("33%", 1000, "Width").unwrap(), 330);
        assert_eq!(resolve_place_size("150%", 1000, "Width").unwrap(), 1500);
    }

    #[test]
    fn place_size_rejects_zero_and_garbage() {
        for token in ["0%", "1%", "abc", "0", "-5", "50 %", "%"] {
            let base = if token == "1%" { 10 } else { 1920 };
            assert!(
                resolve_place_size(token, base, "Width").is_err(),
                "expected {token} to be refused"
            );
        }
    }

    #[test]
    fn center_axis_aliases() {
        assert_eq!(parse_center_axis("h").unwrap(), "horizontal");
        assert_eq!(parse_center_axis("horizontal").unwrap(), "horizontal");
        assert_eq!(parse_center_axis("v").unwrap(), "vertical");
        assert_eq!(parse_center_axis("vertical").unwrap(), "vertical");
        assert_eq!(parse_center_axis("both").unwrap(), "both");
        assert_eq!(parse_center_axis("").unwrap(), "both");
        assert_eq!(
            parse_center_axis("diagonal").unwrap_err().to_string(),
            "Invalid axis: diagonal. Must be 'horizontal', 'vertical', or 'both'"
        );
    }

    #[test]
    fn center_rect_keeps_the_size_and_the_other_axis() {
        let workarea = Rect {
            x: 0,
            y: 27,
            width: 1920,
            height: 1053,
        };
        let frame = Rect {
            x: 10,
            y: 20,
            width: 801,
            height: 600,
        };
        let rect = |x, y| Rect {
            x,
            y,
            width: 801,
            height: 600,
        };
        assert_eq!(center_rect("both", frame, workarea), rect(559, 253));
        assert_eq!(center_rect("horizontal", frame, workarea), rect(559, 20));
        assert_eq!(center_rect("vertical", frame, workarea), rect(10, 253));
        // One pixel larger than the workarea stays at offset 0, not -1.
        let wide = Rect {
            width: 1921,
            ..frame
        };
        assert_eq!(center_rect("horizontal", wide, workarea).x, 0);
    }

    #[test]
    fn place_size_is_bounded_to_the_frame_limit() {
        // A literal or a product above the frame limit must not be reported
        // as the requested size. Unchecked, the first percentage's i64
        // product wraps to 1920 in a release build and gives width 19.
        for token in [
            "4611686018427387905%",
            "9223372036854775807%",
            "200000000%",
            "9999999999",
            "2147483647",
            "1000001",
            "52084%",
        ] {
            assert!(
                resolve_place_size(token, 1920, "Width").is_err(),
                "expected {token} to be refused"
            );
        }
        assert_eq!(
            resolve_place_size("1000000", 1920, "Width").unwrap(),
            1000000
        );
        // 52083% of 1920 is 999993 pixels, and 52084% is 1000012.
        assert_eq!(resolve_place_size("52083%", 1920, "Width").unwrap(), 999993);
    }

    #[test]
    fn place_position_literal_is_bounded_to_the_frame_limit() {
        for token in [
            "9999999999",
            "-9999999999",
            "2147483647",
            "-2147483648",
            "1000001",
            "-1000001",
        ] {
            assert!(
                resolve_place_position(token, Axis::X, 0, 1920, 100).is_err(),
                "expected {token} to be refused"
            );
        }
        assert_eq!(
            resolve_place_position("1000000", Axis::X, 0, 1920, 100).unwrap(),
            1000000
        );
        assert_eq!(
            resolve_place_position("-1000000", Axis::Y, 0, 1080, 100).unwrap(),
            -1000000
        );
    }

    #[test]
    fn place_size_messages() {
        let err = resolve_place_size("0%", 1920, "Width").unwrap_err();
        assert_eq!(err.to_string(), "Width percentage resolves to 0 pixels: 0%");
        let err = resolve_place_size("abc", 1920, "Width").unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid Width: abc. Use a positive number or percentage like 50%"
        );
    }

    #[test]
    fn place_position_literals_and_keywords() {
        let x = |t: &str, size| resolve_place_position(t, Axis::X, 0, 1920, size).unwrap();
        assert_eq!(
            resolve_place_position("100", Axis::X, 0, 1920, 800).unwrap(),
            100
        );
        assert_eq!(
            resolve_place_position("-50", Axis::X, 0, 1920, 800).unwrap(),
            -50
        );
        assert_eq!(
            resolve_place_position("left", Axis::X, 10, 1920, 800).unwrap(),
            10
        );
        assert_eq!(x("center", 800), 560);
        assert_eq!(x("right", 800), 1120);

        let y = |t: &str| resolve_place_position(t, Axis::Y, 27, 1053, 600).unwrap();
        assert_eq!(y("top"), 27);
        assert_eq!(y("center"), 253);
        assert_eq!(y("bottom"), 480);
    }

    #[test]
    fn place_position_window_larger_than_workarea_goes_negative() {
        assert_eq!(
            resolve_place_position("right", Axis::X, 0, 800, 1000).unwrap(),
            -200
        );
        assert_eq!(
            resolve_place_position("center", Axis::X, 0, 800, 1000).unwrap(),
            -100
        );
        assert_eq!(
            resolve_place_position("bottom", Axis::Y, 27, 600, 1000).unwrap(),
            -373
        );
    }

    #[test]
    fn place_position_rejects_wrong_keyword_for_the_axis() {
        let err = resolve_place_position("middle", Axis::X, 0, 1920, 800).unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid X position: middle. Use a number or left|center|right"
        );
        let err = resolve_place_position("sideways", Axis::Y, 0, 1080, 600).unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid Y position: sideways. Use a number or top|center|bottom"
        );
        // top/bottom belong to Y, left/right to X; neither crosses over.
        assert!(resolve_place_position("top", Axis::X, 0, 1920, 800).is_err());
        assert!(resolve_place_position("left", Axis::Y, 0, 1080, 600).is_err());
    }

    #[test]
    fn place_rect_resolves_all_four_tokens_together() {
        // Sample workarea (0, 27, 1920, 1053), the same one the tile cases use.
        let wa = Rect {
            x: 0,
            y: 27,
            width: 1920,
            height: 1053,
        };

        // Half width, full height, centred. The alignment needs the resolved
        // SIZE, so a wrong order here would centre against the wrong width.
        assert_eq!(
            resolve_place_rect(["center", "top", "50%", "100%"], wa).unwrap(),
            Rect {
                x: 480,
                y: 27,
                width: 960,
                height: 1053
            }
        );
        // Pixels and keywords mix, and bottom-right lands flush with the edges.
        assert_eq!(
            resolve_place_rect(["right", "bottom", "800", "600"], wa).unwrap(),
            Rect {
                x: 1120,
                y: 480,
                width: 800,
                height: 600
            }
        );
        // A negative X is a coordinate, not an error.
        assert_eq!(
            resolve_place_rect(["-50", "100", "33%", "50%"], wa).unwrap(),
            Rect {
                x: -50,
                y: 100,
                width: 633,
                height: 526
            }
        );
    }

    #[test]
    fn place_rect_reports_the_first_bad_token() {
        let wa = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        // Sizes resolve before positions, so a bad WIDTH wins over a bad X.
        let err = resolve_place_rect(["sideways", "top", "abc", "100%"], wa).unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid WIDTH: abc. Use a positive number or percentage like 50%"
        );
        let err = resolve_place_rect(["sideways", "top", "50%", "100%"], wa).unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid X position: sideways. Use a number or left|center|right"
        );
    }

    #[test]
    fn place_tokens_are_checked_without_a_workarea() {
        assert!(check_place_tokens(["center", "top", "50%", "100%"]).is_ok());
        assert!(check_place_tokens(["-50", "100", "800", "600"]).is_ok());
        // 1% has the right syntax; only a workarea narrower than 100 px
        // refuses it.
        assert!(check_place_tokens(["0", "0", "1%", "50%"]).is_ok());
        for (tokens, message) in [
            (
                ["sideways", "top", "abc", "100%"],
                "Invalid WIDTH: abc. Use a positive number or percentage like 50%",
            ),
            // 0% is 0 pixels on every workarea, so no workarea is needed.
            (
                ["sideways", "top", "0%", "100%"],
                "WIDTH percentage resolves to 0 pixels: 0%",
            ),
            (
                ["0", "0", "50%", "00%"],
                "HEIGHT percentage resolves to 0 pixels: 00%",
            ),
            (
                ["0", "0", "50%", "9999999999"],
                "Invalid HEIGHT: 9999999999. Use a positive number or percentage like 50%",
            ),
            (
                ["0", "0", "1000001", "50%"],
                "Invalid WIDTH: 1000001. Use a positive number or percentage like 50%",
            ),
            (
                ["1000001", "0", "50%", "50%"],
                "Invalid X position: 1000001. Use a number or left|center|right",
            ),
            (
                ["0", "-1000001", "50%", "50%"],
                "Invalid Y position: -1000001. Use a number or top|center|bottom",
            ),
            (
                ["sideways", "top", "50%", "100%"],
                "Invalid X position: sideways. Use a number or left|center|right",
            ),
            (
                ["left", "left", "50%", "100%"],
                "Invalid Y position: left. Use a number or top|center|bottom",
            ),
        ] {
            assert_eq!(check_place_tokens(tokens).unwrap_err().to_string(), message);
        }
    }

    #[test]
    fn tile_grid_pixels() {
        // Sample workarea (0, 27, 1920, 1053): cell_w=480, cell_h=526.
        let wa = Rect {
            x: 0,
            y: 27,
            width: 1920,
            height: 1053,
        };
        let cell = |p| resolve_tile_geometry(p, wa).unwrap();
        assert_eq!(
            cell("top-left"),
            Rect {
                x: 0,
                y: 27,
                width: 480,
                height: 526
            }
        );
        assert_eq!(
            cell("top-right"),
            Rect {
                x: 1440,
                y: 27,
                width: 480,
                height: 526
            }
        );
        assert_eq!(
            cell("center"),
            Rect {
                x: 480,
                y: 27,
                width: 960,
                height: 1052
            }
        );
        assert_eq!(
            cell("bottom-right"),
            Rect {
                x: 1440,
                y: 553,
                width: 480,
                height: 526
            }
        );
        // Three of four columns, full height: 1440 wide, and wide-right starts
        // one cell in.
        assert_eq!(
            cell("wide-left"),
            Rect {
                x: 0,
                y: 27,
                width: 1440,
                height: 1052
            }
        );
        assert_eq!(
            cell("wide-right"),
            Rect {
                x: 480,
                y: 27,
                width: 1440,
                height: 1052
            }
        );
        assert_eq!(
            cell("top-center"),
            Rect {
                x: 480,
                y: 27,
                width: 960,
                height: 526
            }
        );
        assert_eq!(
            cell("left"),
            Rect {
                x: 0,
                y: 27,
                width: 480,
                height: 1052
            }
        );
        assert_eq!(
            cell("right"),
            Rect {
                x: 1440,
                y: 27,
                width: 480,
                height: 1052
            }
        );
        assert_eq!(
            cell("bottom-left"),
            Rect {
                x: 0,
                y: 553,
                width: 480,
                height: 526
            }
        );
        assert_eq!(
            cell("bottom-center"),
            Rect {
                x: 480,
                y: 553,
                width: 960,
                height: 526
            }
        );
    }

    #[test]
    fn tile_grid_floors_cells_and_leaves_a_remainder() {
        // Workarea width 1001 is not divisible by 4: cell_w floors to 250 and
        // the grid leaves a 1px remainder at the right edge.
        let wa = Rect {
            x: 0,
            y: 0,
            width: 1001,
            height: 1000,
        };
        assert_eq!(
            resolve_tile_geometry("top-left", wa).unwrap(),
            Rect {
                x: 0,
                y: 0,
                width: 250,
                height: 500
            }
        );
        assert_eq!(
            resolve_tile_geometry("top-right", wa).unwrap(),
            Rect {
                x: 750,
                y: 0,
                width: 250,
                height: 500
            }
        );
    }

    #[test]
    fn tile_rejects_an_unknown_position() {
        let wa = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let err = resolve_tile_geometry("nowhere", wa).unwrap_err();
        assert!(err.to_string().starts_with("Invalid position: nowhere\n"));
        assert!(err.to_string().contains("bottom-center"));
    }

    #[test]
    fn the_usage_text_names_exactly_the_tile_positions_and_all_resolve() {
        let named: Vec<&str> = TILE_USAGE
            .lines()
            .skip(1)
            .flat_map(|line| line.split(',').map(str::trim))
            .collect();
        assert_eq!(named, TILE_POSITIONS);
        let wa = Rect {
            x: 0,
            y: 27,
            width: 1920,
            height: 1053,
        };
        for position in TILE_POSITIONS {
            assert!(resolve_tile_geometry(position, wa).is_ok(), "{position}");
        }
    }
}
