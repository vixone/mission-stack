//! Shared implementation of the legacy v2 embedding worker protocol.
#[cfg(feature = "candle")]
mod candle;
#[cfg(feature = "candle")]
mod stream;

use anyhow::{ensure, Result};
#[cfg(feature = "candle")]
pub use candle::embed_candle;
use serde::Deserialize;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use tokenizers::{PaddingParams, Tokenizer, TruncationParams};

pub const DIM: usize = 768;
const LIMIT: u64 = 1 << 20;
pub const MODEL: &str = "fast-bge-base-en-v1.5";

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct Request {
    cache: String,
    query: bool,
    texts: Vec<String>,
}

pub struct Batch {
    pub shape: [usize; 2],
    pub ids: Vec<u32>,
    pub mask: Vec<u32>,
    pub types: Vec<u32>,
}

fn read_request(input: impl Read) -> Result<Request> {
    let mut raw = Vec::new();
    input.take(LIMIT + 1).read_to_end(&mut raw)?;
    ensure!(raw.len() as u64 <= LIMIT, "oversize request");
    let req: Request = serde_json::from_slice(&raw)?;
    let count = req.texts.len();
    ensure!(
        (1..=8).contains(&count) && (!req.query || count == 1),
        "invalid batch"
    );
    ensure!(!req.cache.is_empty(), "empty model cache");
    Ok(req)
}

pub fn encode(tokenizer: &[u8], query: bool, texts: Vec<String>) -> Result<Batch> {
    let count = texts.len();
    let mut tokenizer = Tokenizer::from_bytes(tokenizer).map_err(anyhow::Error::from_boxed)?;
    // sugarme/tokenizer v0.3.0 treats strip_accents:null as false.
    // HF Rust otherwise inherits lowercase=true and changes WordPiece IDs.
    tokenizer.with_normalizer(Some(tokenizers::normalizers::BertNormalizer::new(
        true,
        true,
        Some(false),
        true,
    )));
    tokenizer
        .with_truncation(Some(TruncationParams {
            max_length: 512,
            ..Default::default()
        }))
        .map_err(anyhow::Error::from_boxed)?;
    tokenizer.with_padding(Some(PaddingParams::default()));
    let prefix = if query { "query: " } else { "passage: " };
    let inputs: Vec<_> = texts
        .into_iter()
        // Go strings.ToLower uses simple mappings. Rust expands U+0130
        // to 'i' plus a combining dot, which produces a different token.
        .map(|s| format!("{prefix}{}", s.replace('İ', "i")))
        .collect();
    let encoded = tokenizer
        .encode_batch(inputs, true)
        .map_err(anyhow::Error::from_boxed)?;
    let len = encoded.first().map_or(0, |row| row.len());
    ensure!(
        (1..=512).contains(&len) && encoded.iter().all(|e| e.len() == len),
        "invalid token shape"
    );
    Ok(Batch {
        shape: [count, len],
        ids: encoded.iter().flat_map(|e| e.get_ids()).copied().collect(),
        mask: encoded
            .iter()
            .flat_map(|e| e.get_attention_mask())
            .copied()
            .collect(),
        types: encoded
            .iter()
            .flat_map(|e| e.get_type_ids())
            .copied()
            .collect(),
    })
}

fn normalize(row: &mut [f32]) -> Result<()> {
    ensure!(row.len() == DIM, "wrong dimensions");
    // Match fastembed-go c03c160: f32 accumulator, epsilon after division.
    let norm = (row.iter().map(|x| x * x).sum::<f32>() as f64).sqrt() as f32;
    ensure!(norm.is_finite() && norm > 0., "invalid embedding");
    for x in row {
        *x = *x / norm + 1e-12;
    }
    Ok(())
}

pub fn run_worker(
    model_root: impl FnOnce(&Path) -> Result<PathBuf>,
    embed: impl FnOnce(&Path, bool, Vec<String>) -> Result<Vec<Vec<f32>>>,
) -> Result<()> {
    let req = read_request(io::stdin().lock())?;
    let root = model_root(Path::new(&req.cache))?;
    let count = req.texts.len();
    let mut rows = embed(&root, req.query, req.texts)?;
    ensure!(rows.len() == count, "wrong batch length");
    for row in &mut rows {
        normalize(row)?;
    }
    serde_json::to_writer(io::stdout().lock(), &rows)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_malformed_and_oversize_requests() -> Result<()> {
        for raw in [
            r#"{"Cache":"/models","Query":false,"Texts":[]}"#,
            r#"{"Cache":"/models","Query":true,"Texts":["a","b"]}"#,
            r#"{"Cache":"/models","Query":false,"Texts":["1","2","3","4","5","6","7","8","9"]}"#,
            r#"{"Cache":"/models","Query":false,"Texts":[1]}"#,
            r#"{"Cache":"/models","Texts":["a"]}"#,
            r#"{"Cache":"/models","Query":false,"Texts":["a"],"Other":0}"#,
            r#"{"Cache":"/models","Query":false,"Texts":["a"]} {}"#,
        ] {
            assert!(read_request(raw.as_bytes()).is_err());
        }
        let mut raw = br#"{"Cache":"/models","Query":true,"Texts":["a"]}"#.to_vec();
        raw.resize(LIMIT as usize, b' ');
        assert_eq!(read_request(raw.as_slice())?.texts, ["a"]);
        raw.push(b' ');
        assert!(read_request(raw.as_slice()).is_err());
        Ok(())
    }

    #[test]
    fn rejects_invalid_vectors() {
        for x in [0., f32::NAN, f32::INFINITY] {
            assert!(normalize(&mut [x; DIM]).is_err());
        }
        assert!(normalize(&mut [1.; DIM - 1]).is_err());
    }

    #[test]
    fn matches_go_epsilon() -> Result<()> {
        let mut row = [0.; DIM];
        row[..2].copy_from_slice(&[3., 4.]);
        normalize(&mut row)?;
        assert_eq!(&row[..3], &[0.6, 0.8, 1e-12]);
        Ok(())
    }
}
