use ggit_core::graph::{layout, walk_all, CommitInfo, Edge, EdgeKind, GraphLayout};
use ggit_core::repo::open;
use ggit_core::testing::TestRepo;
use std::collections::HashMap;

// ---------- helpers ----------

fn oracle(t: &TestRepo, revs: &[&str]) -> Vec<String> {
    let mut args = vec!["log", "--date-order", "--format=%H"];
    args.extend_from_slice(revs);
    t.git(&args)
        .lines()
        .map(str::to_string)
        .filter(|l| !l.is_empty())
        .collect()
}

fn walk_ids(t: &TestRepo) -> Vec<String> {
    let repo = open(t.path()).unwrap();
    walk_all(&repo).unwrap().into_iter().map(|c| c.id).collect()
}

fn walk_and_layout(t: &TestRepo) -> (Vec<CommitInfo>, GraphLayout) {
    let repo = open(t.path()).unwrap();
    let commits = walk_all(&repo).unwrap();
    let g = layout(&commits);
    assert_eq!(g.rows.len(), commits.len());
    (commits, g)
}

fn row_of(commits: &[CommitInfo], sha: &str) -> usize {
    commits
        .iter()
        .position(|c| c.id == sha)
        .unwrap_or_else(|| panic!("{sha} not in walk"))
}

fn merges(edges: &[Edge]) -> Vec<&Edge> {
    edges.iter().filter(|e| e.kind == EdgeKind::Merge).collect()
}

/// Writes `file` and commits it with both dates fixed at `BASE_TIME + at`.
fn commit_at(t: &TestRepo, at: i64, file: &str, msg: &str) -> String {
    std::fs::write(t.path().join(file), msg).unwrap();
    t.git_at(at, &["add", "--", file]);
    t.git_at(at, &["commit", "-q", "-m", msg]);
    t.git(&["rev-parse", "HEAD"])
}

// ---------- fixtures ----------

/// Two branches, two merges, an annotated tag on a side branch and a commit
/// reachable only from a (lightweight) tag.
fn fixture_walk() -> TestRepo {
    let t = TestRepo::new();
    t.commit("a.txt", "1", "c1");
    let c2 = t.commit("a.txt", "2", "c2");
    t.branch("feat");
    t.checkout("feat");
    t.commit("f.txt", "1", "f1");
    t.tag("side-tag", true);
    t.checkout("main");
    t.commit("a.txt", "3", "c3");
    t.checkout("feat");
    t.commit("f.txt", "2", "f2");
    t.checkout("main");
    t.merge("feat", "merge feat");
    t.branch("topic");
    t.checkout("topic");
    t.commit("t.txt", "1", "t1");
    t.checkout("main");
    t.commit("a.txt", "4", "c4");
    t.merge("topic", "merge topic");
    t.git(&["checkout", "-q", "--detach", &c2]);
    t.commit("d.txt", "1", "d1");
    t.tag("only-tag", false);
    t.checkout("main");
    t
}

fn fixture_linear() -> TestRepo {
    let t = TestRepo::new();
    for i in 0..5 {
        t.commit("a.txt", &i.to_string(), &format!("c{i}"));
    }
    t
}

/// main: c1 - c2 - c3 - M ; feature from c2: f1 - f2, merged into M.
/// Returns (repo, fork commit c2, merge commit M).
fn fixture_branch_merge() -> (TestRepo, String, String) {
    let t = TestRepo::new();
    t.commit("a.txt", "1", "c1");
    let fork = t.commit("a.txt", "2", "c2");
    t.branch("feature");
    t.checkout("feature");
    t.commit("f.txt", "1", "f1");
    t.commit("f.txt", "2", "f2");
    t.checkout("main");
    t.commit("a.txt", "3", "c3");
    let m = t.merge("feature", "merge feature");
    (t, fork, m)
}

/// Two feature branches merged one after the other.
fn fixture_lane_reuse() -> TestRepo {
    let t = TestRepo::new();
    t.commit("a.txt", "1", "c1");
    t.branch("a");
    t.checkout("a");
    t.commit("x.txt", "1", "a1");
    t.checkout("main");
    t.merge("a", "merge a");
    t.branch("b");
    t.checkout("b");
    t.commit("y.txt", "1", "b1");
    t.checkout("main");
    t.merge("b", "merge b");
    t
}

/// Returns (repo, octopus merge commit).
fn fixture_octopus() -> (TestRepo, String) {
    let t = TestRepo::new();
    t.commit("m.txt", "1", "base");
    t.branch("a");
    t.branch("b");
    t.checkout("a");
    t.commit("a.txt", "1", "a1");
    t.checkout("b");
    t.commit("b.txt", "1", "b1");
    t.checkout("main");
    t.commit("m.txt", "2", "m1");
    t.git(&["merge", "-q", "--no-ff", "-m", "octopus", "a", "b"]);
    let m = t.git(&["rev-parse", "HEAD"]);
    (t, m)
}

/// Two unrelated histories with interleaved dates.
fn fixture_two_roots() -> TestRepo {
    let t = TestRepo::new();
    t.commit("a.txt", "1", "r1");
    t.git(&["checkout", "-q", "--orphan", "other"]);
    t.git(&["rm", "-rfq", "."]);
    t.commit("o.txt", "1", "o1");
    t.checkout("main");
    t.commit("a.txt", "2", "m2");
    t.checkout("other");
    t.commit("o.txt", "2", "o2");
    t
}

/// Commits with equal committer dates (ties) across several tips.
fn fixture_ties() -> TestRepo {
    let t = TestRepo::new();
    commit_at(&t, 100, "r.txt", "r");
    for name in ["a", "b", "c"] {
        t.git(&["branch", name]);
    }
    for name in ["c", "a", "b"] {
        t.checkout(name);
        commit_at(&t, 200, &format!("{name}.txt"), &format!("{name}1"));
    }
    t.checkout("main");
    commit_at(&t, 200, "m.txt", "m1");
    t.git_at(300, &["merge", "-q", "--no-ff", "-m", "merge a", "a"]);
    t.git_at(300, &["branch", "z"]);
    t.checkout("z");
    commit_at(&t, 300, "z.txt", "z1");
    t.checkout("main");
    t
}

/// `git clone --depth 2` of [`fixture_walk`]: the boundary cuts through the
/// last merge, leaving several shallow (parentless) commits.
fn fixture_shallow() -> TestRepo {
    fixture_walk().shallow_clone_to(2)
}

// ---------- walk ----------

#[test]
fn walk_matches_git_date_order() {
    let t = fixture_walk();
    let expected = oracle(&t, &["--all"]);
    assert_eq!(expected.len(), 10);
    assert_eq!(walk_ids(&t), expected);
}

#[test]
fn walk_matches_git_with_detached_head_and_remote_tracking() {
    let origin = fixture_walk();
    let clone = origin.clone_to();
    origin.commit("a.txt", "5", "ahead on origin");
    clone.git(&["fetch", "-q", "origin"]);
    clone.commit("local.txt", "1", "local only");
    let c = clone.git(&["rev-parse", "HEAD~1"]);
    clone.git(&["checkout", "-q", "--detach", &c]);
    clone.commit("detached.txt", "1", "detached only");
    assert_eq!(walk_ids(&clone), oracle(&clone, &["--all"]));
}

#[test]
fn walk_excludes_stash() {
    let t = fixture_walk();
    t.stash("a.txt", "dirty", "wip");
    let ids = walk_ids(&t);
    assert_eq!(ids, oracle(&t, &["--exclude=refs/stash", "--all"]));
    let stash = t.git(&["rev-parse", "refs/stash"]);
    assert!(!ids.contains(&stash));
}

#[test]
fn walk_ties_match_git() {
    let t = fixture_ties();
    assert_eq!(walk_ids(&t), oracle(&t, &["--all"]));
}

#[test]
fn walk_of_shallow_clone_matches_git() {
    let t = fixture_shallow();
    assert!(t.path().join(".git").join("shallow").exists());
    let repo = open(t.path()).unwrap();
    let commits = walk_all(&repo).unwrap();
    let ids: Vec<_> = commits.iter().map(|c| c.id.clone()).collect();
    assert_eq!(ids, oracle(&t, &["--all"]));
    // Parents as git reports them: none beyond the shallow boundary.
    for c in &commits {
        let expected = t.git(&["log", "-1", "--format=%P", &c.id]);
        let expected: Vec<_> = expected.split_whitespace().collect();
        assert_eq!(c.parents, expected, "parents of {}", c.id);
    }
    assert!(commits.iter().filter(|c| c.parents.is_empty()).count() >= 2);
    let g = layout(&commits);
    check_layout_invariants("shallow", &commits, &g);
}

#[test]
fn walk_of_empty_repo_is_empty() {
    let t = TestRepo::new();
    assert!(walk_ids(&t).is_empty());
}

#[test]
fn commit_info_fields() {
    let t = TestRepo::new();
    let c1 = t.commit("a.txt", "1", "first");
    std::fs::write(t.path().join("a.txt"), "2").unwrap();
    t.git(&["commit", "-qam", "subject line\n\nbody text"]);
    let c2 = t.git(&["rev-parse", "HEAD"]);
    let repo = open(t.path()).unwrap();
    let commits = walk_all(&repo).unwrap();
    assert_eq!(commits.len(), 2);
    let head = &commits[0];
    assert_eq!(head.id, c2);
    assert_eq!(head.parents, vec![c1.clone()]);
    assert_eq!(head.summary, "subject line");
    assert_eq!(head.author_name, "Test");
    assert_eq!(head.author_email, "test@example.com");
    let at: i64 = t.git(&["log", "-1", "--format=%at", &c2]).parse().unwrap();
    assert_eq!(head.author_time, at);
    assert!(commits[1].parents.is_empty());
}

// ---------- robustness ----------

#[test]
fn dangling_refs_are_skipped() {
    let t = fixture_walk();
    let expected = oracle(&t, &["--all"]);
    let before = open(t.path()).unwrap().refs().unwrap();
    let git_dir = t.path().join(".git");
    // A ref pointing at a nonexistent object, and a symref to a missing ref.
    std::fs::write(
        git_dir.join("refs").join("heads").join("broken"),
        "0123456789abcdef0123456789abcdef01234567\n",
    )
    .unwrap();
    std::fs::write(
        git_dir.join("refs").join("tags").join("dangling-sym"),
        "ref: refs/heads/does-not-exist\n",
    )
    .unwrap();

    let repo = open(t.path()).unwrap();
    assert_eq!(repo.refs().unwrap(), before);
    assert_eq!(
        walk_all(&repo)
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect::<Vec<_>>(),
        expected
    );
}

#[test]
fn packed_refs_are_read() {
    let t = fixture_walk();
    let before_refs = open(t.path()).unwrap().refs().unwrap();
    let before_walk = walk_ids(&t);
    t.git(&["pack-refs", "--all"]);
    assert!(t.path().join(".git").join("packed-refs").exists());
    assert!(!t
        .path()
        .join(".git")
        .join("refs")
        .join("heads")
        .join("feat")
        .exists());
    assert_eq!(open(t.path()).unwrap().refs().unwrap(), before_refs);
    assert_eq!(walk_ids(&t), before_walk);
    assert_eq!(before_walk, oracle(&t, &["--all"]));
}

// ---------- layout ----------

#[test]
fn linear_history_single_lane() {
    let (commits, g) = walk_and_layout(&fixture_linear());
    assert_eq!(commits.len(), 5);
    assert!(g.rows.iter().all(|r| r.lane == 0));
    assert_eq!(g.max_lanes, 1);
    // Every row but the root continues lane 0 with a single pass edge.
    for row in &g.rows[..4] {
        assert_eq!(
            row.edges,
            vec![Edge {
                from_lane: 0,
                to_lane: 0,
                color: 0,
                kind: EdgeKind::Pass
            }]
        );
    }
    assert!(g.rows[4].edges.is_empty());
}

#[test]
fn branch_and_merge_uses_two_lanes() {
    let (t, fork, m) = fixture_branch_merge();
    let (commits, g) = walk_and_layout(&t);
    assert_eq!(g.max_lanes, 2);
    let mi = row_of(&commits, &m);
    assert_eq!(g.rows[mi].lane, 0);
    let me = merges(&g.rows[mi].edges);
    assert_eq!(me.len(), 1);
    assert_eq!((me[0].from_lane, me[0].to_lane), (0, 1));
    assert_eq!(me[0].color, 1);
    // The feature lane joins the fork commit with a branch edge in the row above it.
    let fi = row_of(&commits, &fork);
    assert!(g.rows[fi - 1]
        .edges
        .iter()
        .any(|e| e.kind == EdgeKind::Branch && e.from_lane == 1 && e.to_lane == 0));
    // From the fork commit on, lane 1 is closed.
    for row in &g.rows[fi..] {
        assert_eq!(row.lane, 0);
        assert!(row.edges.iter().all(|e| e.from_lane == 0 && e.to_lane == 0));
    }
}

#[test]
fn lane_reuse_after_branch_ends() {
    let (_, g) = walk_and_layout(&fixture_lane_reuse());
    assert_eq!(g.max_lanes, 2);
}

#[test]
fn octopus_merge_three_parents() {
    let (t, m) = fixture_octopus();
    let (commits, g) = walk_and_layout(&t);
    let mi = row_of(&commits, &m);
    assert_eq!(commits[mi].parents.len(), 3);
    let me = merges(&g.rows[mi].edges);
    assert_eq!(me.len(), 2);
    assert_ne!(me[0].to_lane, me[1].to_lane);
    assert!(me.iter().all(|e| e.from_lane == g.rows[mi].lane));
    assert!(me.iter().all(|e| e.to_lane != g.rows[mi].lane));
    assert_eq!(g.max_lanes, 3);
}

#[test]
fn two_roots() {
    let t = fixture_two_roots();
    let (commits, g) = walk_and_layout(&t);
    assert_eq!(commits.len(), 4);
    assert_eq!(commits.iter().filter(|c| c.parents.is_empty()).count(), 2);
    assert_eq!(g.max_lanes, 2);
}

fn info(id: &str, parents: &[&str]) -> CommitInfo {
    CommitInfo {
        id: id.into(),
        parents: parents.iter().map(|p| p.to_string()).collect(),
        summary: id.into(),
        author_name: "T".into(),
        author_email: "t@e".into(),
        author_time: 0,
    }
}

#[test]
fn layout_ignores_unknown_parents() {
    // `a` merges a parent that is not in the slice; `b`'s only parent is unknown.
    let commits = [info("a", &["b", "missing"]), info("b", &["gone"])];
    let g = layout(&commits);
    assert_eq!(g.max_lanes, 1);
    assert_eq!(
        g.rows[0].edges,
        vec![Edge {
            from_lane: 0,
            to_lane: 0,
            color: 0,
            kind: EdgeKind::Pass
        }]
    );
    assert!(g.rows[1].edges.is_empty());
    check_layout_invariants("unknown", &commits, &g);

    // Unknown first parent: the known second parent continues the commit's lane.
    let commits = [info("a", &["missing", "b"]), info("x", &[]), info("b", &[])];
    let g = layout(&commits);
    assert!(merges(&g.rows[0].edges).is_empty());
    assert_eq!(g.rows[0].edges[0].kind, EdgeKind::Pass);
    check_layout_invariants("unknown-first", &commits, &g);
    assert!(reaches(&g, 0, 2));
}

#[test]
fn layout_ignores_parent_listed_above_child() {
    let commits = [info("a", &[]), info("b", &["a"]), info("c", &["b", "a"])];
    let g = layout(&commits);
    assert!(g.rows[0].edges.is_empty());
    assert!(g.rows[1].edges.is_empty());
    assert!(g.rows[2].edges.is_empty());
    assert_eq!(g.max_lanes, 1);
    check_layout_invariants("upward", &commits, &g);
}

#[test]
fn layout_of_empty_input() {
    let g = layout(&[]);
    assert!(g.rows.is_empty());
    assert_eq!(g.max_lanes, 0);
}

#[test]
fn edge_kind_serializes_lowercase() {
    let e = Edge {
        from_lane: 1,
        to_lane: 0,
        color: 3,
        kind: EdgeKind::Branch,
    };
    assert_eq!(
        serde_json::to_value(&e).unwrap(),
        serde_json::json!({ "fromLane": 1, "toLane": 0, "color": 3, "kind": "branch" })
    );
    assert_eq!(
        serde_json::to_value(EdgeKind::Pass).unwrap(),
        serde_json::json!("pass")
    );
    assert_eq!(
        serde_json::to_value(EdgeKind::Merge).unwrap(),
        serde_json::json!("merge")
    );
}

/// Follows the drawn edges from commit row `i` down to row `j`; true if some
/// edge leaving the commit dot reaches `rows[j].lane` without crossing another
/// commit's dot.
fn reaches(g: &GraphLayout, i: usize, j: usize) -> bool {
    let start = g.rows[i].lane;
    g.rows[i]
        .edges
        .iter()
        .filter(|e| e.from_lane == start)
        .any(|first| {
            let mut lane = first.to_lane;
            for row in &g.rows[i + 1..j] {
                if lane == row.lane {
                    return false;
                }
                let next: Vec<_> = row
                    .edges
                    .iter()
                    .filter(|e| e.from_lane == lane && e.kind != EdgeKind::Merge)
                    .collect();
                if next.len() != 1 {
                    return false;
                }
                lane = next[0].to_lane;
            }
            lane == g.rows[j].lane
        })
}

/// Asserts that drawn lines are continuous: every segment starts at the
/// commit dot or where a segment of the row above ended, and every segment
/// ends at the next commit dot or continues in the next row.
fn check_continuity(name: &str, g: &GraphLayout) {
    for (i, r) in g.rows.iter().enumerate() {
        for e in &r.edges {
            if e.from_lane == r.lane {
                continue;
            }
            let fed = i > 0 && g.rows[i - 1].edges.iter().any(|p| p.to_lane == e.from_lane);
            assert!(
                fed,
                "{name}: row {i} edge {e:?} starts in an empty slot: {:#?}",
                &g.rows[i.saturating_sub(1)..=i]
            );
        }
        if i == 0 {
            continue;
        }
        for p in &g.rows[i - 1].edges {
            if p.to_lane == r.lane {
                continue;
            }
            assert!(
                r.edges.iter().any(|e| e.from_lane == p.to_lane),
                "{name}: row {} edge {p:?} dead-ends at row {i}: {:#?}",
                i - 1,
                &g.rows[i - 1..=i]
            );
        }
    }
}

/// Layout invariants; parents absent from `commits` or listed above their
/// child are expected to get no line and are skipped.
fn check_layout_invariants(name: &str, commits: &[CommitInfo], g: &GraphLayout) {
    let row: HashMap<&str, usize> = commits
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();
    for (i, c) in commits.iter().enumerate() {
        let r = &g.rows[i];
        assert!(r.lane < g.max_lanes, "{name}: row {i} lane out of range");
        assert!(r.color < 8, "{name}: row {i} color out of range");
        for e in &r.edges {
            assert!(e.from_lane < g.max_lanes && e.to_lane < g.max_lanes);
            assert!(e.color < 8);
        }
        for p in &c.parents {
            let Some(&j) = row.get(p.as_str()).filter(|&&j| j > i) else {
                continue;
            };
            assert!(
                reaches(g, i, j),
                "{name}: edge from row {i} does not reach parent row {j}: {:#?}",
                &g.rows[i..=j]
            );
        }
    }
    check_continuity(name, g);
}

/// For walk output: every parent is present and below its child.
fn assert_parents_below(name: &str, commits: &[CommitInfo]) {
    let row: HashMap<&str, usize> = commits
        .iter()
        .enumerate()
        .map(|(i, c)| (c.id.as_str(), i))
        .collect();
    for (i, c) in commits.iter().enumerate() {
        for p in &c.parents {
            assert!(
                row.get(p.as_str()).is_some_and(|&j| j > i),
                "{name}: parent {p} of row {i}"
            );
        }
    }
}

#[test]
fn every_parent_edge_lands_on_parent_lane() {
    let fixtures: Vec<(&str, TestRepo)> = vec![
        ("walk", fixture_walk()),
        ("linear", fixture_linear()),
        ("branch_merge", fixture_branch_merge().0),
        ("lane_reuse", fixture_lane_reuse()),
        ("octopus", fixture_octopus().0),
        ("two_roots", fixture_two_roots()),
        ("ties", fixture_ties()),
        ("shallow", fixture_shallow()),
    ];
    for (name, t) in &fixtures {
        let (commits, g) = walk_and_layout(t);
        assert_parents_below(name, &commits);
        check_layout_invariants(name, &commits, &g);
    }
}
