import json
from pathlib import Path

import pytest

from saya_app.services.speech_text import clean_speech, prepare_speech, pronunciation_text, speech_language
from saya_app.services.local_tts import VoiceSettings


CASES = json.loads(Path(__file__).with_name('speech_text_cases.json').read_text(encoding='utf-8'))


@pytest.mark.parametrize('case', CASES)
def test_normalized_text_and_chinese_language_routing(case):
    clean = clean_speech(case['raw'])
    assert clean == case['clean']
    assert speech_language(clean, 'Chinese') == case['language']


def test_no_empty_speech_and_no_persisted_setting_mutation():
    settings = VoiceSettings(language='Chinese')
    text, applied = prepare_speech('你好😊，hello world。', settings)
    assert text == '你好，hello world。'
    assert applied.language == 'Auto'
    assert settings.language == 'Chinese'
    with pytest.raises(ValueError, match='没有可朗读'):
        prepare_speech('😊 [微笑] !!!', settings)

@pytest.mark.parametrize('decoration', ['( ˘ ³˘)♥', '（˘³˘）', '(ᴗзᴗ)', r'¯\_(ツ)_/¯'])
def test_model_emoticons_are_silent_without_an_extra_pause(decoration):
    text = f'Doctor，晚上好。\n\n{decoration}\n\nReady when you are。'
    clean = clean_speech(text)
    assert clean == 'Doctor，晚上好。\n\nReady when you are。'
    assert clean_speech(clean) == clean
    assert speech_language(clean, 'Chinese') == 'Auto'


def test_phonetics_exponents_and_japanese_parentheses_remain():
    text = '短音符号（˘）、指数（x³）和日语词（ツアー）。'
    assert clean_speech(text) == text


@pytest.mark.parametrize('language', ['Auto', 'English', 'Japanese', 'German'])
def test_other_explicit_languages_are_preserved(language):
    assert speech_language('中文 English', language) == language


def test_adverbial_de_pronunciation_cue_preserves_other_uses_of_di():
    original='满心欢喜地走过来，悄悄地把杯子放下。我的书掉在地上，地球还在转。'
    guided='满心欢喜的走过来，悄悄的把杯子放下。我的书掉在地上，地球还在转。'
    assert clean_speech(original)==original
    assert pronunciation_text(original)==guided
    assert pronunciation_text('小心翼翼地看当地的地铁图。')=='小心翼翼的看当地的地铁图。'
