"""Speech to text worker for the Claude task panel's mic button.

Loads mlx-whisper large-v3-turbo once (the robot project's venv and model cache on the Kingston
drive; the first load takes ~40 s), prints {"ready": true}, then for each audio file path read
from stdin prints one JSON line {"text": ..., "language": ...} or {"error": ...}.
Exits when stdin closes.
"""

import json
import sys

import mlx_whisper
import numpy as np

REPO = "mlx-community/whisper-large-v3-turbo"
# Whisper sometimes writes Traditional characters for Mandarin; a Simplified prompt nudges it.
ZH_PROMPT = "以下是普通话的句子，使用简体中文。"
KNOWN = {"en", "zh", "de"}


def run(audio, language=None):
    kw = {"path_or_hf_repo": REPO, "condition_on_previous_text": False, "verbose": None}
    if language:
        kw["language"] = language
        if language == "zh":
            kw["initial_prompt"] = ZH_PROMPT
    return mlx_whisper.transcribe(audio, **kw)


def transcribe(path):
    audio = mlx_whisper.audio.load_audio(path)
    out = run(audio)
    lang = out.get("language") or "en"
    if lang == "zh":  # second pass with the Simplified prompt
        out = run(audio, "zh")
    elif lang not in KNOWN:  # short noise heard as another language: assume English
        lang = "en"
        out = run(audio, "en")
    return {"text": (out.get("text") or "").strip(), "language": lang}


def say(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    run(np.zeros(16000, dtype=np.float32), "en")  # load the model now
    say({"ready": True})
    for line in sys.stdin:
        path = line.strip()
        if not path:
            continue
        try:
            say(transcribe(path))
        except Exception as e:  # noqa: BLE001
            say({"error": str(e)[-300:]})


if __name__ == "__main__":
    main()
