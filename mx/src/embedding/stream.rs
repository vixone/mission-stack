//! Read the converted BGE checkpoint in file order, retaining only F32 weights.
use anyhow::{ensure, Result};
use candle_core::{DType, Device, Tensor};
use candle_nn::VarBuilder;
use safetensors::tensor::Metadata;
use std::collections::HashMap;
use std::io::Read;

// The pinned 197 F16 tensors contain 108,891,648 elements (scripts/convert-bge.py).
const PAYLOAD_LIMIT: usize = 217_783_296;

pub fn weights(mut input: impl Read) -> Result<VarBuilder<'static>> {
    let mut prefix = [0; 8];
    input.read_exact(&mut prefix)?;
    let len = usize::try_from(u64::from_le_bytes(prefix))?;
    ensure!(len <= 1 << 20, "oversize checkpoint header");
    let mut header = vec![0; len];
    input.read_exact(&mut header)?;
    let metadata: Metadata = serde_json::from_slice(&header)?;
    let mut entries: Vec<_> = metadata.tensors().into_iter().collect();
    entries.sort_unstable_by_key(|(_, info)| info.data_offsets.0);

    let mut tensors = HashMap::new();
    let mut cursor = 0;
    for (name, info) in entries {
        let (start, end) = info.data_offsets;
        ensure!(info.dtype == safetensors::Dtype::F16, "expected F16");
        let bytes = info.shape.iter().try_fold(2usize, |n, d| n.checked_mul(*d));
        ensure!(
            start == cursor
                && end > start
                && end <= PAYLOAD_LIMIT
                && end - start <= 64 << 20
                && Some(end - start) == bytes,
            "invalid BGE tensor layout"
        );
        // Release the large word embedding buffer before loading encoder layers.
        let mut buf = vec![0; end - start];
        input.read_exact(&mut buf)?;
        let tensor = Tensor::from_raw_buffer(&buf, DType::F16, &info.shape, &Device::Cpu)?;
        tensors.insert(name.to_string(), tensor.to_dtype(DType::F32)?);
        cursor = end;
    }
    ensure!(input.read(&mut prefix)? == 0, "trailing checkpoint data");
    Ok(VarBuilder::from_tensors(tensors, DType::F32, &Device::Cpu))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkpoint() -> Vec<u8> {
        let header = br#"{"z":{"dtype":"F16","shape":[2],"data_offsets":[0,4]},"a":{"dtype":"F16","shape":[1],"data_offsets":[4,6]}}"#;
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend(header);
        bytes.extend([0, 60, 0, 192, 0, 56]);
        bytes
    }

    #[test]
    fn follows_file_offsets_not_names() -> Result<()> {
        let vb = weights(checkpoint().as_slice())?;
        assert_eq!(vb.get(2, "z")?.to_vec1::<f32>()?, [1., -2.]);
        assert_eq!(vb.get(1, "a")?.to_vec1::<f32>()?, [0.5]);
        Ok(())
    }

    #[test]
    fn rejects_incomplete_and_extra_data() {
        let mut bytes = checkpoint();
        assert!(weights(&bytes[..bytes.len() - 1]).is_err());
        bytes.push(0);
        assert!(weights(bytes.as_slice()).is_err());
        assert!(weights(&u64::MAX.to_le_bytes()[..]).is_err());
    }
}
