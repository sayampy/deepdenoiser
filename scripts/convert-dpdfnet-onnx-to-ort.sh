#!/usr/bin/env bash
set -euo pipefail

# Convert the official DPDFNet-2/4/8 ONNX streaming exports into ORT format.
# The resulting filenames are dpdfnet2.ort, dpdfnet4.ort and dpdfnet8.ort.
#
# Usage:
#   bash scripts/convert-dpdfnet-onnx-to-ort.sh ./onnx ./ort
#
# Use ONNX Runtime Python 1.24.3 to match the app's onnxruntime-react-native
# 1.24.3 runtime. The models are exported for 16 kHz, ARM CPU inference.

SOURCE_DIR="${1:-./onnx}"
OUTPUT_DIR="${2:-./ort}"

python - <<'PY'
import onnxruntime
required = "1.24.3"
actual = onnxruntime.__version__
if actual != required:
    raise SystemExit(
        "Use onnxruntime==" + required + " to match the app runtime; found " + actual
    )
PY

mkdir -p "$OUTPUT_DIR"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

for model in dpdfnet2 dpdfnet4 dpdfnet8; do
  input="$SOURCE_DIR/$model.onnx"
  if [[ ! -s "$input" ]]; then
    echo "Missing ONNX model: $input" >&2
    exit 1
  fi
  cp "$input" "$WORK_DIR/$model.onnx"
done

# Convert all three together so required_operators.config covers every model.
python -m onnxruntime.tools.convert_onnx_models_to_ort \
  --optimization_style Fixed \
  --target_platform arm \
  --output_dir "$OUTPUT_DIR" \
  "$WORK_DIR"

for model in dpdfnet2 dpdfnet4 dpdfnet8; do
  output="$OUTPUT_DIR/$model.ort"
  if [[ ! -s "$output" ]]; then
    echo "ORT conversion did not create $output" >&2
    exit 1
  fi
done

echo "Converted models:"
sha256sum "$OUTPUT_DIR/dpdfnet2.ort" "$OUTPUT_DIR/dpdfnet4.ort" "$OUTPUT_DIR/dpdfnet8.ort"
