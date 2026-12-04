# Sourced by the two daily Saya entry points after resolving the tools directory.
chat_port=18081
chat_model=saya-legacy-local
pin_chat=0
if [[ -f "$tools/spark-qwen-chat/active" ]]; then
  chat_port=18082
  chat_model=qwen3.6-35b-a3b-nvfp4
  pin_chat=1
fi
