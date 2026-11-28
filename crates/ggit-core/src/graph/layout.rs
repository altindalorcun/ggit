//! Lane layout for drawing the commit graph.
//!
//! Standard active-lanes algorithm: each lane holds the row of the commit it
//! expects next. A commit takes the leftmost lane expecting it (other lanes
//! expecting it close into it), else the leftmost free slot. Its first parent
//! continues its lane; each additional parent goes to the leftmost lane
//! already expecting that parent, else to a new leftmost free slot.

use super::CommitInfo;
use serde::Serialize;
use std::collections::HashMap;
use ts_rs::TS;

/// Kind of a line segment between two consecutive rows.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub enum EdgeKind {
    /// A lane continuing to the next row.
    Pass,
    /// From this row's commit to a parent in another lane.
    Merge,
    /// A lane that started at a child above joining the next row's commit.
    Branch,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
/// Line segment from a lane on this row's center line to a lane on the next
/// row's center line.
pub struct Edge {
    pub from_lane: u16,
    pub to_lane: u16,
    /// Lane-color index `0..=7`.
    pub color: u8,
    pub kind: EdgeKind,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct GraphRow {
    /// Lane of this row's commit.
    pub lane: u16,
    /// Lane-color index `0..=7` of the commit's lane.
    pub color: u8,
    pub edges: Vec<Edge>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../../src/ipc/bindings/")]
pub struct GraphLayout {
    /// One row per input commit, in input order.
    pub rows: Vec<GraphRow>,
    /// Number of lane slots used at the widest row.
    pub max_lanes: u16,
}

#[derive(Clone, Copy)]
struct Lane {
    /// Row of the commit this lane leads to.
    expect: usize,
    color: u8,
}

fn lane_u16(lane: usize) -> u16 {
    u16::try_from(lane).unwrap_or(u16::MAX)
}

/// Color of a lane allocated at slot `lane`; stable for the lane's lifetime.
fn lane_color(lane: usize) -> u8 {
    (lane % 8) as u8
}

/// Leftmost free slot, growing the lane vector if every slot is taken.
fn free_slot(lanes: &mut Vec<Option<Lane>>) -> usize {
    match lanes.iter().position(Option::is_none) {
        Some(l) => l,
        None => {
            lanes.push(None);
            lanes.len() - 1
        }
    }
}

/// Lays out `commits` (children before parents, e.g. [`super::walk_all`]
/// output). Parents that are absent from `commits`, or listed above their
/// child, get no line.
pub fn layout(commits: &[CommitInfo]) -> GraphLayout {
    let row_of: HashMap<&str, usize> = commits
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();
    let mut lanes: Vec<Option<Lane>> = Vec::new();
    let mut rows: Vec<GraphRow> = Vec::with_capacity(commits.len());
    let mut max_lanes = 0usize;
    let mut parent_rows: Vec<usize> = Vec::new();

    for (i, commit) in commits.iter().enumerate() {
        let expecting = |slot: &Option<Lane>| slot.is_some_and(|l| l.expect == i);
        let (lane, color) = match lanes.iter().position(expecting) {
            Some(l) => (l, lanes[l].map_or(0, |l| l.color)),
            None => {
                let l = free_slot(&mut lanes);
                (l, lane_color(l))
            }
        };

        // Finish the previous row: lines into this commit end at its lane.
        if let Some(prev) = rows.last_mut() {
            for e in &mut prev.edges {
                let to = usize::from(e.to_lane);
                if to != lane && lanes.get(to).is_some_and(expecting) {
                    e.to_lane = lane_u16(lane);
                    if e.kind == EdgeKind::Pass {
                        e.kind = EdgeKind::Branch;
                    }
                }
            }
        }

        // Lanes expecting this commit close into it; its own lane is reassigned below.
        for slot in lanes.iter_mut() {
            if expecting(slot) {
                *slot = None;
            }
        }

        parent_rows.clear();
        parent_rows.extend(
            commit
                .parents
                .iter()
                .filter_map(|p| row_of.get(p.as_str()).copied())
                .filter(|&j| j > i),
        );
        let mut merges = Vec::new();
        // Slots opened in this row for additional parents: only the merge
        // edge enters them, so they get no `pass` edge here.
        let mut opened: Vec<usize> = Vec::new();
        let mut parents = parent_rows.iter().copied();
        if let Some(first) = parents.next() {
            lanes[lane] = Some(Lane {
                expect: first,
                color,
            });
        }
        for p in parents {
            let target = match lanes.iter().position(|s| s.is_some_and(|l| l.expect == p)) {
                Some(l) => l,
                None => {
                    let l = free_slot(&mut lanes);
                    lanes[l] = Some(Lane {
                        expect: p,
                        color: lane_color(l),
                    });
                    opened.push(l);
                    l
                }
            };
            if target != lane {
                merges.push(Edge {
                    from_lane: lane_u16(lane),
                    to_lane: lane_u16(target),
                    color: lanes[target].map_or(0, |l| l.color),
                    kind: EdgeKind::Merge,
                });
            }
        }

        let mut edges: Vec<Edge> = lanes
            .iter()
            .enumerate()
            .filter(|(l, _)| !opened.contains(l))
            .filter_map(|(l, slot)| {
                slot.map(|s| Edge {
                    from_lane: lane_u16(l),
                    to_lane: lane_u16(l),
                    color: s.color,
                    kind: EdgeKind::Pass,
                })
            })
            .collect();
        edges.extend(merges);

        max_lanes = max_lanes.max(lanes.len()).max(lane + 1);
        while lanes.last().is_some_and(Option::is_none) {
            lanes.pop();
        }
        rows.push(GraphRow {
            lane: lane_u16(lane),
            color,
            edges,
        });
    }

    GraphLayout {
        rows,
        max_lanes: lane_u16(max_lanes),
    }
}
