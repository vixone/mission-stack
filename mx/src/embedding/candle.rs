use crate::{encode, stream, Batch};
use anyhow::{ensure, Context, Result};
use candle_core::{Device, Tensor};
use candle_transformers::models::bert::{BertModel, Config, HiddenAct};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;
use std::path::Path;

// Asset hashes for the local BGE bundle documented in mx/MODEL.md.
const TOKENIZER: (&str, u64, &str) = (
    "tokenizer.json",
    711_396,
    "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
);
const CONFIG: (&str, u64, &str) = (
    "config.json",
    740,
    "86f84a5285de7f1ee673f712387219ef1e261ec27dcd870e793a80f9da1aaa3b",
);
const WEIGHTS: (&str, u64, &str) = (
    "model.safetensors",
    217_805_328,
    "db8675926955e6bfe3e65758358ed6a314e20de0cf421a9e4d19b01cfc39e4b9",
);

fn open_asset(root: &Path, name: &str, size: u64) -> Result<File> {
    let path = root.join(name);
    let meta = path
        .metadata()
        .with_context(|| format!("stat {}", path.display()))?;
    ensure!(
        meta.is_file() && meta.len() == size,
        "unexpected size or file type for {name}"
    );
    File::open(&path).with_context(|| format!("open {}", path.display()))
}

fn check_digest(name: &str, expected: &str, hash: impl std::fmt::LowerHex) -> Result<()> {
    ensure!(
        format!("{hash:x}") == expected,
        "SHA-256 mismatch for {name}"
    );
    Ok(())
}

fn read_asset(root: &Path, (name, size, expected): (&str, u64, &str)) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_asset(root, name, size)?
        .take(size + 1)
        .read_to_end(&mut bytes)?;
    check_digest(name, expected, Sha256::digest(&bytes))?;
    Ok(bytes)
}

// Hash the bytes consumed by the streaming loader without buffering the checkpoint.
struct HashReader<R> {
    input: R,
    hash: Sha256,
}

impl<R: Read> Read for HashReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.input.read(buf)?;
        self.hash.update(&buf[..n]);
        Ok(n)
    }
}

// Attention scratch space scales with rows * width². Keep short batches
// intact and cap each forward pass at four full contexts per head.
const ATTENTION_CELLS: usize = 4 * 512 * 512;

// Also split if a second forward pass saves a full context of padding.
// The tokenizer pads on the right. A literal [PAD] can be a real input token,
// so use the attention mask rather than the token id to find the last token.
fn infer(
    batch: Batch,
    mut forward: impl FnMut(Batch) -> Result<Vec<Vec<f32>>>,
) -> Result<Vec<Vec<f32>>> {
    let [n, width] = batch.shape;
    if n == 1 || n * width <= 512 {
        return forward(batch);
    }
    let mut rows: Vec<_> = batch
        .mask
        .chunks_exact(width)
        .enumerate()
        .map(|(i, mask)| (mask.iter().rposition(|&x| x != 0).map_or(0, |p| p + 1), i))
        .collect();
    rows.sort_unstable();
    let (saved, split) = (1..n)
        .map(|k| (k * (width - rows[k - 1].0), k))
        .max()
        .unwrap();
    let split = if saved >= 512 && rows[0].0 > 0 {
        split
    } else if n * width * width <= ATTENTION_CELLS {
        return forward(batch);
    } else {
        n
    };

    let mut result = vec![Vec::new(); n];
    for bucket in [&rows[..split], &rows[split..]] {
        let Some(&(len, _)) = bucket.last() else {
            continue;
        };
        let rows_per_pass = (ATTENTION_CELLS / (len * len)).max(1);
        for group in bucket.chunks(rows_per_pass) {
            let select = |values: &[u32]| {
                group
                    .iter()
                    .flat_map(|&(_, i)| &values[i * width..i * width + len])
                    .copied()
                    .collect()
            };
            let vectors = forward(Batch {
                shape: [group.len(), len],
                ids: select(&batch.ids),
                types: select(&batch.types),
                mask: select(&batch.mask),
            })?;
            anyhow::ensure!(vectors.len() == group.len(), "wrong group length");
            for (&(_, i), vector) in group.iter().zip(vectors) {
                result[i] = vector;
            }
        }
    }
    Ok(result)
}

pub fn embed_candle(root: &Path, query: bool, texts: Vec<String>) -> Result<Vec<Vec<f32>>> {
    let tokenizer = read_asset(root, TOKENIZER)?;
    let mut config: Config = serde_json::from_slice(&read_asset(root, CONFIG)?)?;
    let batch = encode(&tokenizer, query, texts)?;
    // The optimized ONNX graph uses FastGelu, not config.json's exact GELU.
    config.hidden_act = HiddenAct::GeluApproximate;

    let (name, size, expected) = WEIGHTS;
    let mut input = HashReader {
        input: open_asset(root, name, size)?,
        hash: Sha256::new(),
    };
    let vb = stream::weights(&mut input).with_context(|| format!("load {name}"))?;
    check_digest(name, expected, input.hash.finalize())?;

    let dev = &Device::Cpu;
    let model = BertModel::load(vb, &config)?;
    infer(batch, |batch| {
        let [n, len] = batch.shape;
        let tensor = |values| Tensor::from_vec(values, (n, len), dev);
        let hidden = model.forward(
            &tensor(batch.ids)?,
            &tensor(batch.types)?,
            Some(&tensor(batch.mask)?),
        )?;
        Ok(hidden.narrow(1, 0, 1)?.squeeze(1)?.to_vec2::<f32>()?)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds_attention_work_per_forward_and_restores_row_order() -> Result<()> {
        for (lengths, shapes) in [
            ([512; 8], vec![[4, 512], [4, 512]]),
            ([256; 8], vec![[8, 256]]),
            (
                [512, 3, 511, 4, 512, 3, 510, 512],
                vec![[3, 4], [4, 512], [1, 512]],
            ),
        ] {
            let width = *lengths.iter().max().unwrap();
            let batch = Batch {
                shape: [lengths.len(), width],
                ids: (0..8).flat_map(|i| std::iter::repeat_n(i, width)).collect(),
                types: vec![0; lengths.len() * width],
                mask: lengths
                    .iter()
                    .flat_map(|&len| (0..width).map(move |pos| u32::from(pos < len)))
                    .collect(),
            };
            let mut calls = Vec::new();
            let result = infer(batch, |b| {
                calls.push(b.shape);
                Ok(b.ids
                    .chunks_exact(b.shape[1])
                    .map(|row| vec![row[0] as f32])
                    .collect())
            })?;
            assert_eq!(calls, shapes);
            assert_eq!(result, (0..8).map(|i| vec![i as f32]).collect::<Vec<_>>());
        }
        Ok(())
    }

    #[test]
    fn splits_only_expensive_padding_and_restores_order() -> Result<()> {
        for (lengths, shapes) in [
            ([512, 3, 5, 3], vec![[3, 5], [1, 512]]),
            ([256, 512, 256, 512], vec![[2, 256], [2, 512]]),
            ([512, 510, 511, 512], vec![[4, 512]]),
        ] {
            let mut batch = Batch {
                shape: [4, 512],
                ids: vec![],
                types: vec![],
                mask: vec![],
            };
            for (i, len) in lengths.iter().enumerate() {
                batch.ids.extend(std::iter::repeat_n(i as u32, 512));
                batch.types.extend(std::iter::repeat_n(10 + i as u32, 512));
                batch.mask.extend((0..512).map(|pos| u32::from(pos < *len)));
            }
            let mut calls = Vec::new();
            let vectors = infer(batch, |b| {
                calls.push(b.shape);
                let [n, width] = b.shape;
                let mut vectors = vec![];
                for i in 0..n {
                    let start = i * width;
                    let id = b.ids[start];
                    for j in 0..width {
                        assert_eq!(b.ids[start + j], id);
                        assert_eq!(b.types[start + j], id + 10);
                        assert_eq!(b.mask[start + j], u32::from(j < lengths[id as usize]));
                    }
                    vectors.push(vec![id as f32]);
                }
                Ok(vectors)
            })?;
            assert_eq!(calls, shapes);
            assert_eq!(vectors, [vec![0.], vec![1.], vec![2.], vec![3.]]);
        }
        Ok(())
    }
}
