"""Local candidate retrieval for ambiguous preferences."""
from functools import lru_cache
import os
from pathlib import Path

READING_THEME = (
    '阅读界面的背景色和主题配色',
    '看文章时阅读页面使用浅色底面和深色文字',
    '电子书阅读界面使用暗色的纯色背景',
)
NEARBY_TOPICS = (
    '调整电子书的屏幕亮度和背光',
    '喜欢小说文字的写作风格和题材',
    '制作演示文稿、封面或幻灯片的背景色',
    '标记阅读内容，在阅读页面上做笔记、加标注、高亮、水印',
    '屏幕上的字体大小、布局、页边框和分栏',
    '终端和代码编辑器的界面颜色',
)
READING_ACTIVITY = ('读书浏览小说文章', '阅读电子书、报告、讲义和文档', '用平板看电子文档和书')
OTHER_ACTIVITY = (
    '制作幻灯片或演示文稿', '编程或者操作终端', '制作封面、排版、剪图和截图',
    '看电视视频、电影或玩游戏', '打开软件编辑表格或写文章',
)

class LocalEmbeddings:
    def __init__(self, directory):
        import onnxruntime
        from tokenizers import Tokenizer

        self.tokenizer = Tokenizer.from_file(str(directory / 'tokenizer.json'))
        self.tokenizer.enable_truncation(max_length=128)
        self.tokenizer.enable_padding()
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        self.session = onnxruntime.InferenceSession(
            str(directory / 'model_quantized.onnx'), options, providers=['CPUExecutionProvider'],
        )
        self.inputs = {node.name for node in self.session.get_inputs()}

    @lru_cache(maxsize=2048)
    def vector(self, text):
        import numpy as np

        tokens = self.tokenizer.encode(text)
        features = {
            'input_ids': tokens.ids, 'attention_mask': tokens.attention_mask, 'token_type_ids': tokens.type_ids,
        }
        embedding = self.session.run(None, {key: np.asarray([features[key]], dtype=np.int64) for key in self.inputs})[0]
        vector = embedding[0, 0]
        return vector / np.linalg.norm(vector)


@lru_cache(maxsize=1)
def local_embeddings():
    directory = os.environ.get('SAYA_LAB_SEMANTIC_DIR')
    return LocalEmbeddings(Path(directory)) if directory else None


def similarity(encoder, vector, examples):
    return max(float(vector @ encoder.vector(example)) for example in examples)


def theme_sources(text, sources, *, palette=None):
    """Return ranked source wording for candidate review, never a same-meaning judgment."""
    encoder = local_embeddings()
    if not encoder or not sources:
        return []
    vector = encoder.vector(text)
    positive = similarity(encoder, vector, READING_THEME)
    negative = similarity(encoder, vector, NEARBY_TOPICS)
    if positive < 0.63 or positive - negative < 0.035:
        if not palette:
            return []
        activity, color = palette
        activity_vector = encoder.vector(activity)
        reading = similarity(encoder, activity_vector, READING_ACTIVITY)
        other = similarity(encoder, activity_vector, OTHER_ACTIVITY)
        if reading < 0.52 or reading - other < 0.065:
            return []
        vector = encoder.vector(f'阅读界面的页面背景与主题配色：{color}')
    ranked = sorted({(float(vector @ encoder.vector(source)), source) for source in sources}, reverse=True)
    return [source for score, source in ranked if score >= 0.54]
