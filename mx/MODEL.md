# Prepare a local model for mx

Only semantic builds need weights. The model-free build and keyword lookup
work without Python or model files. Neither mx nor the Docker image
downloads a model.

Start with a trusted FastEmbed BGEBaseENV15 cache. You need the exact
`model_optimized.onnx`, `config.json` and `tokenizer.json` from its
`fast-bge-base-en-v1.5` directory. Check the SHA-256 values below. A different
BGE checkpoint with the same name is not interchangeable. The model's own
license applies. Keep the files outside the checkout.

| File | SHA-256 |
| --- | --- |
| `model_optimized.onnx` | `4e556722bc4f65716c544c8a931f1e90fb3f866e5741fd93a96f051d673339c7` |
| `config.json` | `86f84a5285de7f1ee673f712387219ef1e261ec27dcd870e793a80f9da1aaa3b` |
| `tokenizer.json` | `d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66` |
| `model.safetensors` (output) | `db8675926955e6bfe3e65758358ed6a314e20de0cf421a9e4d19b01cfc39e4b9` |

## Convert once

The [converter](../scripts/convert-bge.py) was tested with CPython 3.12,
NumPy 2.5.5, ONNX 1.23.2 and safetensors 0.8.0. Use a Python environment
with those packages available. From the repository root in Bash:

```sh
set -eu
source_dir=/path/to/cache/fast-bge-base-en-v1.5
export MEMORY_MODEL_DIR="$HOME/mx-models"
dest="$MEMORY_MODEL_DIR/fast-bge-base-en-v1.5"
mkdir -p "$MEMORY_MODEL_DIR"
mkdir "$dest"
cp "$source_dir/config.json" "$source_dir/tokenizer.json" "$dest/"
python3 -B scripts/convert-bge.py "$source_dir/model_optimized.onnx" "$dest/model.safetensors"
shasum -a 256 "$dest"/*
```

On Linux, use `sha256sum` if `shasum` is unavailable. The converter validates
the input digest before parsing, splits fused attention weights and transposes
dense matrices. It maps 149 float16 initializers to 197 tensors. It needs a
filesystem supporting hard links and will not overwrite a destination.

## Run

Compare all three output file hashes with the table. Set `MEMORY_MODEL_DIR`
to the parent of `fast-bge-base-en-v1.5`. The worker verifies the JSON files
and the 217,805,328-byte checkpoint before use. The original ONNX file,
ONNX Runtime and the Python packages are not needed for inference.

See [semantic recall](../README.md#semantic-recall-and-duplicate-checks) for
build and verification commands or [Docker](DOCKER.md#optional-semantic-recall)
for a read-only model mount.
