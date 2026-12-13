//! Calibrated passage ranking shared by the preview and write gate.
use super::lessons;
use anyhow::{bail, ensure, Context, Result};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::io::{self, Write};

const DIMS: usize = 768;
const TOP_K: usize = 5;
const TAIL_GAP: f64 = 0.05;
const MERGE: f64 = 0.96;
const LIKELY: f64 = 0.93;
const RELATED: f64 = 0.90;

struct Match {
    key: String,
    excerpt: String,
    score: f64,
}

fn tier(score: f64) -> &'static str {
    if score >= MERGE {
        "merge"
    } else if score >= LIKELY {
        "likely"
    } else if score >= RELATED {
        "related"
    } else {
        "none"
    }
}

fn excerpt(text: &str) -> String {
    const LIMIT: usize = 200;
    if let Some(newline) = text.find('\n').filter(|&i| i > 0 && i < LIMIT) {
        return text[..newline].to_owned();
    }
    if text.len() <= LIMIT {
        return text.to_owned();
    }
    // Go truncates bytes, and its JSON encoder replaces each invalid byte.
    let mut end = LIMIT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_owned();
    for _ in end..LIMIT {
        out.push('\u{fffd}');
    }
    out.push_str("...");
    out
}

fn hit(key: &str, excerpt: &str, score: f64, tier: &str) -> Value {
    json!({
        "type": "lesson", "key": key, "score": score, "excerpt": excerpt,
        "provenance": "bd:lesson", "tier": tier,
    })
}

pub(super) fn check(
    src: &Connection,
    db: &Connection,
    query: &[f32],
    proposed_key: &str,
) -> Result<Value> {
    ensure!(query.len() == DIMS, "invalid query vector dimensions");
    let query_norm: f64 = query.iter().map(|&x| f64::from(x).powi(2)).sum();
    ensure!(
        query_norm.is_finite() && query_norm > 0.0,
        "invalid query vector norm"
    );

    let mut ranked: Vec<Match> = Vec::with_capacity(TOP_K);
    let mut exact = None;
    lessons::visit(src, db, |key, text, vector| {
        let (dot, norm) = query
            .iter()
            .zip(vector)
            .fold((0.0, 0.0), |(dot, norm), (&x, &y)| {
                let y = f64::from(y);
                (dot + f64::from(x) * y, norm + y * y)
            });
        let score = (dot / (query_norm * norm).sqrt()).clamp(-1.0, 1.0);
        if key.is_empty() {
            // Go's store excludes the empty key before counting its five hits.
            return;
        }
        if key == proposed_key {
            exact = Some(hit(key, &excerpt(text), 1.0, "existing_key"));
        }
        // For equal scores keep the SQL key order. Go does not specify a tie break.
        let pos = ranked.partition_point(|m| m.score >= score);
        if pos < TOP_K {
            if ranked.len() == TOP_K {
                ranked.pop();
            }
            ranked.insert(
                pos,
                Match {
                    key: key.to_owned(),
                    excerpt: excerpt(text),
                    score,
                },
            );
        }
    })?;

    let mut top = None;
    let mut previous = None;
    let mut matches = Vec::new();
    for m in ranked.into_iter().filter(|m| m.key != proposed_key) {
        if m.score < RELATED || previous.is_some_and(|p: f64| p - m.score > TAIL_GAP) {
            break;
        }
        top.get_or_insert(m.score);
        previous = Some(m.score);
        matches.push(hit(&m.key, &m.excerpt, m.score, tier(m.score)));
    }
    let (verdict, top_score) = if exact.is_some() {
        ("existing_key", 1.0)
    } else {
        let score = top.unwrap_or(0.0);
        (tier(score), score)
    };
    let mut duplicate = json!({
        "verdict": verdict, "top_score": top_score,
        "tiers": { "merge": MERGE, "likely": LIKELY, "related": RELATED },
        "matches": matches,
    });
    if !proposed_key.is_empty() {
        duplicate["proposed_key"] = json!(proposed_key);
    }
    if let Some(exact) = exact {
        duplicate["exact_key"] = exact;
    }
    let mut response = super::envelope("ok");
    response["duplicate"] = duplicate;
    Ok(response)
}

fn suggestion(out: &mut impl Write, key: &str) -> Result<()> {
    if !key.starts_with('-')
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        writeln!(
            out,
            "```bash\nmx remember \"<merged insight>\" --key {key}\n```"
        )?;
    } else {
        let key = key.replace('\'', "'\\''");
        writeln!(
            out,
            "```bash\nmx remember \"<merged insight>\" --key='{key}'\n```"
        )?;
    }
    Ok(())
}

fn preview(out: &mut impl Write, response: &Value) -> Result<()> {
    let dup = &response["duplicate"];
    let verdict = dup["verdict"]
        .as_str()
        .context("missing duplicate verdict")?;
    let matches = dup["matches"]
        .as_array()
        .context("invalid duplicate matches")?;
    match verdict {
        "existing_key" => {
            let key = dup["exact_key"]["key"]
                .as_str()
                .context("missing exact key")?;
            writeln!(out, "⚠️ **Existing key:** `{key}`\n\nUpdate it in place instead of treating this check as a new lesson.")?;
            suggestion(out, key)?;
            if !matches.is_empty() {
                writeln!(out, "\nOther similar lessons:")?;
            }
        }
        "none" => {
            writeln!(out, "✅ No similar lessons found. Safe to `mx remember`.")?;
            return Ok(());
        }
        "merge" | "likely" | "related" => writeln!(out, "⚠️ **Similar lessons already exist:**\n")?,
        _ => bail!("unknown duplicate verdict {verdict:?}"),
    }
    for m in matches {
        let label = match m["tier"].as_str() {
            Some("merge") => "🔴 MERGE CANDIDATE",
            Some("likely") => "🔴 LIKELY DUPLICATE",
            Some("related") => "🟡 RELATED",
            _ => bail!("invalid duplicate match tier"),
        };
        let score = m["score"]
            .as_f64()
            .context("missing duplicate match score")?;
        let key = m["key"].as_str().context("missing duplicate match key")?;
        let excerpt = m["excerpt"]
            .as_str()
            .context("missing duplicate match excerpt")?;
        writeln!(out, "- {label} [{score:.3}] `{key}`\n  {excerpt}\n")?;
    }
    if matches!(verdict, "merge" | "likely") {
        let lead = matches.first().context("missing top duplicate match")?;
        let key = lead["key"].as_str().context("missing top duplicate key")?;
        writeln!(
            out,
            "\n**Recommendation:** Update `{key}` instead of creating a new key."
        )?;
        suggestion(out, key)?;
    }
    Ok(())
}

pub(super) fn print(response: &Value) -> Result<()> {
    preview(&mut io::stdout().lock(), response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(db: &Connection, query: &[f32], proposed_key: &str) -> Result<Value> {
        super::check(db, db, query, proposed_key)
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE memories(key TEXT PRIMARY KEY,text TEXT); CREATE TABLE lesson_vectors (key TEXT PRIMARY KEY, vector BLOB, checksum TEXT, binding TEXT)").unwrap();
        db
    }

    fn vector(score: f32) -> [f32; DIMS] {
        let mut v = [0.0; DIMS];
        v[0] = score;
        v[1] = (1.0 - score * score).sqrt();
        v
    }

    fn raw(vector: &[f32]) -> Vec<u8> {
        vector.iter().flat_map(|x| x.to_le_bytes()).collect()
    }

    fn insert(db: &Connection, key: &str, raw: &[u8]) {
        lessons::seed(db, key, raw);
    }

    fn render(response: &Value) -> String {
        let mut out = Vec::new();
        preview(&mut out, response).unwrap();
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn empty_success_has_verified_duplicate_shape() {
        let response = check(&db(), &vector(1.0), "").unwrap();
        assert_eq!(
            response,
            json!({
                "contract_version": "memory-v2", "outcome":"ok", "hits":[],
                "duplicate": {"verdict": "none", "top_score": 0.0, "matches": [],
                              "tiers": {"merge": 0.96, "likely": 0.93, "related": 0.90}},
            })
        );
        assert_eq!(
            render(&response),
            "✅ No similar lessons found. Safe to `mx remember`.\n"
        );
    }

    #[test]
    fn exact_key_counts_toward_top_five_before_exclusion() {
        let db = db();
        for (key, score) in [
            ("sixth", 0.91),
            ("fourth", 0.93),
            ("second", 0.98),
            ("self", 1.0),
            ("fifth", 0.92),
            ("third", 0.96),
        ] {
            insert(&db, key, &raw(&vector(score)));
        }
        let response = check(&db, &vector(1.0), "self").unwrap();
        let dup = &response["duplicate"];
        assert_eq!(dup["proposed_key"], "self");
        assert_eq!(dup["verdict"], "existing_key");
        assert_eq!(dup["top_score"], 1.0);
        assert_eq!(
            dup["exact_key"],
            json!({
                "type": "lesson", "key": "self", "score": 1.0, "excerpt": "stored lesson",
                "provenance": "bd:lesson", "tier": "existing_key",
            })
        );
        let keys: Vec<_> = dup["matches"]
            .as_array()
            .unwrap()
            .iter()
            .map(|hit| hit["key"].as_str().unwrap())
            .collect();
        assert_eq!(keys, ["second", "third", "fourth", "fifth"]);
        let text = render(&response);
        assert!(text.contains("--key self"));
        assert!(text.contains("Other similar lessons:"));
        assert!(!text.contains("Recommendation"));
    }

    #[test]
    fn tail_gap_uses_adjacent_scores_after_self_filter() {
        let db = db();
        for (key, score) in [
            ("lead", 0.99),
            ("self", 0.96),
            ("tail", 0.93),
            ("low", 0.89),
        ] {
            insert(&db, key, &raw(&vector(score)));
        }
        let exact = check(&db, &vector(1.0), "self").unwrap();
        assert_eq!(exact["duplicate"]["matches"].as_array().unwrap().len(), 1);
        let new = check(&db, &vector(1.0), "new").unwrap();
        let hits = new["duplicate"]["matches"].as_array().unwrap();
        assert_eq!(hits.len(), 3);
        assert_eq!(new["duplicate"]["verdict"], "merge");
        assert_eq!(new["duplicate"]["top_score"], hits[0]["score"]);
        assert!((hits[0]["score"].as_f64().unwrap() - 0.99).abs() < 1e-6);
        assert!(render(&new).contains("mx remember \"<merged insight>\" --key lead"));
    }

    #[test]
    fn exact_key_can_be_outside_the_ranked_hits() {
        let db = db();
        for key in ["a", "b", "c", "d", "e", "f"] {
            insert(&db, key, &raw(&vector(1.0)));
        }
        insert(&db, "self", &raw(&vector(0.0)));
        let response = check(&db, &vector(1.0), "self").unwrap();
        let dup = &response["duplicate"];
        assert_eq!(dup["verdict"], "existing_key");
        assert_eq!(dup["exact_key"]["key"], "self");
        let hits = dup["matches"].as_array().unwrap();
        assert_eq!(hits.len(), 5);
        assert_eq!(hits[4]["key"], "e");
    }

    #[test]
    fn tier_boundaries_are_inclusive() {
        for (score, expected) in [
            (0.96, "merge"),
            (0.959, "likely"),
            (0.93, "likely"),
            (0.929, "related"),
            (0.90, "related"),
            (0.899, "none"),
        ] {
            assert_eq!(tier(score), expected);
        }
    }

    #[test]
    fn corrupt_vectors_never_return_success() {
        for bad in [
            vec![0; 4],
            raw(&[0.0; DIMS]),
            raw(&[f32::NAN; DIMS]),
            raw(&[f32::INFINITY; DIMS]),
        ] {
            let db = db();
            insert(&db, "broken", &bad);
            assert!(check(&db, &vector(1.0), "broken").is_err());
        }
        let db = db();
        for key in ["a", "b", "c", "d", "e", "z"] {
            insert(&db, key, &raw(&vector(1.0)));
        }
        db.execute(
            "UPDATE lesson_vectors SET checksum = 'invalid' WHERE key = 'z'",
            [],
        )
        .unwrap();
        assert!(check(&db, &vector(1.0), "new").is_err());
    }

    #[test]
    fn invalid_queries_fail_on_an_empty_index() {
        let db = db();
        for bad in [
            &[][..],
            &[0.0; DIMS],
            &[f32::NAN; DIMS],
            &[f32::INFINITY; DIMS],
        ] {
            assert!(check(&db, bad, "").is_err());
        }
    }

    #[test]
    fn excerpt_uses_go_byte_limit_and_first_line_rule() {
        assert_eq!(excerpt("first line\nsecond line"), "first line");
        assert_eq!(excerpt("\nsecond line"), "\nsecond line");
        assert_eq!(excerpt(&"x".repeat(250)), format!("{}...", "x".repeat(200)));
        assert_eq!(
            excerpt(&format!("{}€", "x".repeat(198))),
            format!("{}��...", "x".repeat(198))
        );
    }
}
