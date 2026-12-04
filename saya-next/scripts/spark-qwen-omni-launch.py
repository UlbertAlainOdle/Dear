"""Start the Qwen audio pipeline with a bounded cache for the GB10."""
import argparse
from importlib.util import find_spec
import os
from pathlib import Path
import sys
import sysconfig

import yaml


parser = argparse.ArgumentParser()
parser.add_argument('--root', required=True, type=Path)
parser.add_argument('--model', required=True, type=Path)
parser.add_argument('--port', required=True, type=int, choices=(18105, 18107))
parser.add_argument('--eager', action='store_true')
args = parser.parse_args()

os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                  VLLM_WORKER_MULTIPROC_METHOD='spawn', TOKENIZERS_PARALLELISM='false', OMP_NUM_THREADS='4',
                  VLLM_NO_USAGE_STATS='1', DO_NOT_TRACK='1', MAX_JOBS='4')
binary = Path(sys.executable).parent
cuda = Path(sysconfig.get_paths()['purelib']) / 'nvidia/cu13'
os.environ['PATH'] = str(binary) + os.pathsep + os.environ['PATH']
if (cuda / 'bin/nvcc').is_file():
    os.environ.update(CUDA_HOME=str(cuda), CUDA_PATH=str(cuda), CUDACXX=str(cuda / 'bin/nvcc'))
    os.environ['PATH'] = str(cuda / 'bin') + os.pathsep + os.environ['PATH']

omni = Path(find_spec('vllm_omni').origin).parent
deploy = yaml.safe_load((omni / 'deploy/qwen3_tts.yaml').read_text())
connector = deploy['connectors']['connector_of_shared_memory']['extra']
connector.update(initial_codec_chunk_frames=4, codec_chunk_frames=25, decode_batch_max_size=2)
for stage in deploy['stages']:
    stage.update(max_num_seqs=2, gpu_memory_utilization=0.08, compilation_config={'cudagraph_capture_sizes': [1, 2]})
    if stage['stage_id'] == 0:
        # The voice gateway serves one stream at a time. On the 1.7B model,
        # 512 MiB holds a full 4096-token sequence with room for block rounding.
        stage.update(max_model_len=4096, kv_cache_memory_bytes=512 * 1024 ** 2)
    if args.eager:
        stage['enforce_eager'] = True
target = args.root / '.runtime/spark-qwen-omni-deploy.yaml'
target.write_text(yaml.safe_dump(deploy, sort_keys=False))
command = [str(binary / 'vllm'), 'serve', str(args.model), '--omni', '--deploy-config', str(target),
           '--host', '127.0.0.1', '--port', str(args.port), '--served-model-name', 'saya-qwen-tts',
           '--safetensors-load-strategy', 'prefetch',
           '--allowed-local-media-path', str(args.root / 'knowledge_base/tts/voices')]
os.execv(command[0], command)
