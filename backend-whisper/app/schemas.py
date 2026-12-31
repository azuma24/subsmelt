from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .limits import max_beam_size

OutputFormat = Literal["srt", "vtt", "txt", "ass"]
PostAction = Literal["transcribe_only", "transcribe_and_translate"]
ChineseScript = Literal["zh-TW", "zh-CN"]

# NUL cannot pass through a process argument, so it and the other control
# characters become spaces. Tab, newline and carriage return are ordinary
# whitespace and stay as sent.
_CONTROL_TO_SPACE = {code: " " for code in (*range(0x20), *range(0x7F, 0xA0)) if code not in (0x09, 0x0A, 0x0D)}


def _clean_prompt(text: str) -> str:
    # A lone surrogate is not text: UTF-8 cannot encode it for the tokenizer or
    # a process argument, so it is dropped. Everything else reaches the engine as sent.
    return text.encode("utf-8", "ignore").decode("utf-8").translate(_CONTROL_TO_SPACE)


class SubtitleQualityOptions(BaseModel):
    max_line_length: int | None = None
    max_subtitle_duration: float | None = None


class AdvancedSttOptions(BaseModel):
    beam_size: int | None = Field(default=None, strict=True, ge=1)
    patience: float | None = None
    condition_on_previous_text: bool | None = None
    word_timestamps: bool | None = None
    # Spelling hints (hotwords) are not a field: an unknown key is ignored.
    # faster-whisper's hotwords dropped a 30-second window of fast English
    # speech, and the same terms in a 60-token initial prompt still lost windows
    # more often than no hints did. Losing speech is worse than a misspelled name.
    initial_prompt: str | None = None

    @field_validator("beam_size")
    @classmethod
    def _check_beam(cls, value: int | None) -> int | None:
        limit = max_beam_size()
        if value is not None and value > limit:
            raise ValueError(f"Beam size must not exceed {limit}")
        return value

    @field_validator("initial_prompt")
    @classmethod
    def _clean_initial_prompt(cls, prompt: str | None) -> str | None:
        return None if prompt is None else _clean_prompt(prompt)


class TranscribeRequest(BaseModel):
    input_path: str
    output_format: OutputFormat = "srt"
    model: str = "small"
    language: str = "auto"
    device: str = "cpu"
    compute_type: str = "int8"
    use_vad: bool = True
    audio_stream_index: int | None = Field(default=None, strict=True, ge=0, le=2_147_483_647)
    # When the client uploaded only the chosen audio, its original stream index
    # identifies the checkpoint but the packed audio uses automatic mapping.
    source_audio_stream_index: int | None = Field(default=None, strict=True, ge=0, le=2_147_483_647)
    force_recognition: bool = False
    post_action: PostAction = "transcribe_only"
    allow_unsafe: bool = False
    subtitle_quality: SubtitleQualityOptions | None = None
    advanced_options: AdvancedSttOptions | None = None
    # The script a Chinese transcript is converted to; None leaves the model's
    # output as it came. Ignored for every other language.
    chinese_script: ChineseScript | None = None

    @property
    def effective_beam_size(self) -> int:
        # Both Whisper engines default to 5. A lower host limit also applies
        # when no advanced options were submitted.
        if self.advanced_options and self.advanced_options.beam_size is not None:
            return self.advanced_options.beam_size
        return min(5, max_beam_size())


class OpenAIRequest(TranscribeRequest):
    """Only the /v1 adapter can select speech translation or change the wire format."""

    task: Literal["transcribe", "translate"]
    response_format: Literal["json", "verbose_json", "text", "srt", "vtt"]
    temperature: float = Field(ge=0, le=1, allow_inf_nan=False)
    include_words: bool
    stream: bool


class WhisperMetrics(BaseModel):
    """Decoder measurements returned by faster-whisper and its cached results."""

    model_config = ConfigDict(allow_inf_nan=False)

    seek: int
    tokens: list[int]
    temperature: float
    avg_logprob: float
    compression_ratio: float
    no_speech_prob: float

    @classmethod
    def from_segment(cls, segment: object) -> WhisperMetrics | None:
        if hasattr(segment, "seek"):
            return cls.model_validate(segment, from_attributes=True)
        return getattr(segment, "metrics", None)


class HealthResponse(BaseModel):
    ok: bool = True
    service: str = "subsmelt-whisper"
    ffmpeg: bool
    total_ram_mb: int = Field(alias="totalRamMb")
    available_ram_mb: int = Field(alias="availableRamMb")
    capabilities: dict
    model_cache: dict | None = Field(default=None, alias="modelCache")
    # {file, active, error} — whether the server's file logging actually
    # attached. A Windows service and the GUI's CREATE_NO_WINDOW child have no
    # console, so this is the only way a client can tell logging is off and why.
    log_state: dict | None = Field(default=None, alias="logging")
    # Whether the caller's token matched; None when the backend needs no token.
    # /health stays open, so this is how a client learns its token is wrong
    # before a gated call such as /models fails with 401.
    token_accepted: bool | None = Field(default=None, alias="tokenAccepted")

    class Config:
        populate_by_name = True


class UploadTranscribeResponse(BaseModel):
    """The rendered subtitle ``content``; the client writes it to its own path."""

    ok: bool
    content: str
    language: str | None = None
    segments: int = 0
    duration_seconds: float | None = None
    chinese_script: str | None = None
    timings_ms: dict[str, int] | None = None
    checkpoint_hit: bool | None = None
