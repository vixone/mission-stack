//! Relevance rules for lookup. FTS discovery uses Porter,
//! but admission and scoring use a different, deliberately small stemmer.
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

static STOP: LazyLock<HashSet<&str>> = LazyLock::new(|| {
    "a an and are as at be before by can could did do does for from had has have how i in into is it its keep me of on one or our should that the their there these this to use using was were what when where which who why will with would you your unless through after only"
        .split_whitespace().collect()
});
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\pL\p{Nd}]+").unwrap());
static DIGIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Nd}").unwrap());

fn words(text: &str) -> impl Iterator<Item = String> + '_ {
    WORD.find_iter(text)
        .map(|m| {
            // Go uses simple Unicode case mapping, not context-sensitive lowercasing.
            m.as_str()
                .chars()
                .map(|c| c.to_lowercase().next().unwrap())
                .collect::<String>()
        })
        .filter(|w| !STOP.contains(w.as_str()))
}

fn stem(mut w: String) -> String {
    if w.len() > 5 && w.ends_with("ies") {
        w.truncate(w.len() - 3);
        w.push('y');
        return w;
    }
    for suffix in ["ing", "ed", "es", "s"] {
        if w.len() >= 4 + suffix.len() && w.ends_with(suffix) {
            w.truncate(w.len() - suffix.len());
            break;
        }
    }
    if w.ends_with('e') {
        w.pop();
    }
    w
}

pub struct Query {
    pub expression: String,
    positions: HashMap<String, usize>,
    identifiers: u64,
}

impl Query {
    pub fn new(text: &str) -> Self {
        let mut seen = HashSet::new();
        let mut positions = HashMap::new();
        let mut identifiers = 0;
        let mut terms = Vec::new();
        for word in words(text)
            .filter(|w| w.chars().count() > 1 && seen.insert(w.clone()))
            .take(48)
        {
            terms.push(format!("\"{word}\""));
            let pos = positions.len();
            positions.entry(stem(word.clone())).or_insert_with(|| {
                if DIGIT.is_match(&word) {
                    identifiers |= 1 << pos;
                }
                pos
            });
        }
        Self {
            expression: terms.join(" OR "),
            positions,
            identifiers,
        }
    }

    pub fn features(&self, body: &str) -> Features {
        // Each unique query stem has one bit. A phrase ends at bit n if bit
        // n-1 was the preceding non-stop word. Repeated matches count once.
        let (mut matched, mut pairs, mut previous) = (0u64, 0u64, 0u64);
        for word in words(body) {
            let bit = self.positions.get(&stem(word)).map_or(0, |pos| 1u64 << pos);
            matched |= bit;
            pairs |= (previous << 1) & bit;
            previous = bit;
        }
        Features {
            matched: matched.count_ones(),
            phrases: pairs.count_ones(),
            coverage: matched.count_ones() as f64 / self.positions.len().max(1) as f64,
            identifier: matched & self.identifiers != 0,
        }
    }
}

pub struct Features {
    pub matched: u32,
    pub coverage: f64,
    phrases: u32,
    identifier: bool,
}

impl Features {
    pub fn admit(&self, brief: bool, cosine: f64) -> bool {
        if brief {
            return self.matched >= 2
                && (self.coverage >= 0.66 || (self.coverage >= 0.50 && self.phrases > 0));
        }
        if self.matched < 2 {
            return self.matched == 1 && self.coverage == 1.0;
        }
        self.coverage >= 0.54
            || (self.coverage >= 0.42 && self.phrases >= 2)
            || (self.coverage >= 0.34 && self.matched >= 3 && cosine >= 0.78)
            || (self.identifier && self.coverage >= 0.40)
    }

    pub fn score(&self, cosine: f64) -> f64 {
        self.coverage
            + f64::from(self.matched.min(16)) * 0.03
            + f64::from(self.phrases.min(4)) * 0.09
            + cosine.max(0.0) * 0.12
    }
}

#[test]
fn phrase_admission_and_identifier_thresholds() {
    let q = Query::new("catalog writer extra unknown");
    assert!(q.features("catalog and writer").admit(true, 0.0));
    assert!(!q.features("catalog new writer").admit(true, 0.0));
    assert!(!q.features("catalog writer").admit(false, 0.0));
    let q = Query::new("v2 writer alpha beta gamma");
    assert!(q.features("v2 writer").admit(false, 0.0));
    assert!(!q.features("writer alpha").admit(false, 0.0));
}

#[test]
fn cosine_requires_lexical_support_and_does_not_relax_brief() {
    let q = Query::new("alpha beta gamma delta epsilon zeta eta theta");
    let f = q.features("epsilon gamma alpha");
    assert!(!f.admit(false, 0.65));
    assert!(f.admit(false, 0.78));
    assert!(!f.admit(true, 1.0));
    assert!(!q.features("gamma alpha").admit(false, 1.0));
    assert!(!q.features("unrelated").admit(false, 1.0));
    assert!((f.score(0.78) - f.score(0.0) - 0.78 * 0.12).abs() < 1e-12);
    assert_eq!(f.score(-0.2), f.score(0.0));
}

#[test]
fn query_and_stem_deduplication_are_separate() {
    let q = Query::new("the books BOOKS book entries entry");
    assert_eq!(
        q.expression,
        "\"books\" OR \"book\" OR \"entries\" OR \"entry\""
    );
    let f = q.features("book entry book entry");
    assert_eq!((f.matched, f.phrases, f.coverage), (2, 1, 1.0));
    let text = (0..60).map(|i| format!("v{i} ")).collect::<String>();
    assert_eq!(Query::new(&text).features(&text).matched, 48);
}
