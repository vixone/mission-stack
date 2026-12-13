#!/usr/bin/env python3
"""Convert the pinned BGE ONNX encoder to Candle BertModel weights."""

import argparse
import hashlib
import os
import tempfile
from math import prod
from pathlib import Path

import numpy as np
import onnx
from onnx import numpy_helper
from safetensors.numpy import save


INPUT_SHA256 = "4e556722bc4f65716c544c8a931f1e90fb3f866e5741fd93a96f051d673339c7"
HIDDEN = 768
INTERMEDIATE = 3072
LAYERS = 12


def convert(source: Path) -> dict[str, np.ndarray]:
    data = source.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest != INPUT_SHA256:
        raise ValueError(f"wrong input SHA256: expected {INPUT_SHA256}, got {digest}")
    graph = onnx.load_model_from_string(data).graph
    del data

    initializers = {tensor.name: tensor for tensor in graph.initializer}
    if len(graph.initializer) != 149 or len(initializers) != 149:
        raise ValueError("expected 149 distinct ONNX initializers")
    weights: dict[str, np.ndarray] = {}
    input_elements = 0

    def take(name: str, shape: tuple[int, ...]) -> np.ndarray:
        nonlocal input_elements
        tensor = initializers.pop(name)
        if tensor.data_type != onnx.TensorProto.FLOAT16 or tuple(tensor.dims) != shape:
            raise ValueError(f"{name}: expected float16 with shape {shape}")
        if tensor.data_location == onnx.TensorProto.EXTERNAL:
            raise ValueError(f"{name}: external tensor data is not supported")
        input_elements += prod(shape)
        return numpy_helper.to_array(tensor)

    def put(name: str, value: np.ndarray, shape: tuple[int, ...]) -> None:
        if name in weights or value.shape != shape or value.dtype != np.float16:
            raise ValueError(f"{name}: expected a unique float16 tensor with shape {shape}")
        weights[name] = np.ascontiguousarray(value)

    def copy(name: str, shape: tuple[int, ...]) -> None:
        put(name, take(name, shape), shape)

    def layer_norm(prefix: str) -> None:
        for suffix in ("weight", "bias"):
            copy(f"{prefix}.{suffix}", (HIDDEN,))

    copy("embeddings.word_embeddings.weight", (30522, HIDDEN))
    copy("embeddings.position_embeddings.weight", (512, HIDDEN))
    copy("embeddings.token_type_embeddings.weight", (2, HIDDEN))
    layer_norm("embeddings.LayerNorm")

    nodes = {node.name: node for node in graph.node}
    for layer in range(LAYERS):
        prefix = f"encoder.layer.{layer}"
        attention = nodes[f"Attention_{layer}"]
        fused_weight = take(attention.input[1], (HIDDEN, 3 * HIDDEN))
        fused_bias = take(attention.input[2], (3 * HIDDEN,))
        # ORT Attention packs Q, K, V in contiguous blocks on the output axis.
        for index, projection in enumerate(("query", "key", "value")):
            block = slice(index * HIDDEN, (index + 1) * HIDDEN)
            name = f"{prefix}.attention.self.{projection}"
            put(f"{name}.weight", fused_weight[:, block].T, (HIDDEN, HIDDEN))
            put(f"{name}.bias", fused_bias[block], (HIDDEN,))

        for suffix, in_features, out_features in (
            ("attention.output", HIDDEN, HIDDEN),
            ("intermediate", HIDDEN, INTERMEDIATE),
            ("output", INTERMEDIATE, HIDDEN),
        ):
            name = f"{prefix}.{suffix}.dense"
            graph_path = f"/encoder/layer.{layer}/{suffix.replace('.', '/')}"
            node = nodes[f"{graph_path}/dense/MatMul"]
            weight = take(node.input[1], (in_features, out_features))
            put(f"{name}.weight", weight.T, (out_features, in_features))
            copy(f"{name}.bias", (out_features,))

        layer_norm(f"{prefix}.attention.output.LayerNorm")
        layer_norm(f"{prefix}.output.LayerNorm")

    if initializers:
        raise ValueError(f"unmapped initializers: {', '.join(sorted(initializers))}")
    if len(weights) != 197 or sum(value.size for value in weights.values()) != input_elements:
        raise ValueError("output tensor count or total element count does not match the mapping")
    return weights


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", metavar="model_optimized.onnx", type=Path)
    parser.add_argument("destination", metavar="model.safetensors", type=Path)
    args = parser.parse_args()

    try:
        if args.destination.exists() or args.destination.is_symlink():
            raise FileExistsError(f"output already exists: {args.destination}")
        payload = save(convert(args.source))
        # A hard link publishes a complete file and fails if another writer won.
        with tempfile.TemporaryDirectory(dir=args.destination.parent) as tmp:
            staged = Path(tmp) / "weights"
            staged.write_bytes(payload)
            os.link(staged, args.destination)
    except (OSError, ValueError, KeyError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")


if __name__ == "__main__":
    main()
