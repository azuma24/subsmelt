import unittest
from types import SimpleNamespace
from unittest.mock import patch

from app import segments
from app.segments import (
    Segment,
    clamp_to_duration,
    postprocess_segments,
    snap_start_to_words,
    split_long_segments,
)
from app.word_timing import Word


def seg(start, end, text):
    return Segment(start=start, end=end, text=text)


class SplitLongSegmentsTests(unittest.TestCase):
    def test_disabled_when_max_duration_falsy(self):
        segments = [seg(0.0, 10.0, "one two three four")]
        self.assertEqual(split_long_segments(segments, None), segments)
        self.assertEqual(split_long_segments(segments, 0), segments)

    def test_segment_within_limit_is_unchanged(self):
        segments = [seg(0.0, 3.0, "short enough")]
        self.assertEqual(split_long_segments(segments, 5.0), segments)

    def test_long_segment_splits_evenly_at_word_boundaries(self):
        # 8s with max 4s -> 2 chunks of 4s each, words split proportionally.
        segments = [seg(0.0, 8.0, "alpha bravo charlie delta")]
        result = split_long_segments(segments, 4.0)
        self.assertEqual(
            result,
            [seg(0.0, 4.0, "alpha bravo"), seg(4.0, 8.0, "charlie delta")],
        )

    def test_three_way_split(self):
        # 9s with max 3s -> 3 chunks of 3s each.
        segments = [seg(0.0, 9.0, "a b c d e f")]
        result = split_long_segments(segments, 3.0)
        self.assertEqual(
            result,
            [seg(0.0, 3.0, "a b"), seg(3.0, 6.0, "c d"), seg(6.0, 9.0, "e f")],
        )

    def test_split_never_loses_words(self):
        segments = [seg(0.0, 10.0, "one two three four five six seven")]
        result = split_long_segments(segments, 3.0)
        joined = " ".join(s.text for s in result)
        self.assertEqual(joined.split(), ["one", "two", "three", "four", "five", "six", "seven"])


class SplitUnspacedTextTests(unittest.TestCase):
    def test_unspaced_long_segment_splits_by_characters(self):
        text = "これは日本語の長い字幕テキストで空白がありません"
        result = split_long_segments([seg(0.0, 30.0, text)], 5.0)
        self.assertEqual(
            result,
            [
                seg(0.0, 5.0, "これは日"),
                seg(5.0, 10.0, "本語の長"),
                seg(10.0, 15.0, "い字幕テ"),
                seg(15.0, 20.0, "キストで"),
                seg(20.0, 25.0, "空白があ"),
                seg(25.0, 30.0, "りません"),
            ],
        )

    def test_single_latin_word_is_left_whole(self):
        for text in ("Applause", "https://example.com/a/very/long/path"):
            segments = [seg(0.0, 30.0, text)]
            self.assertEqual(split_long_segments(segments, 5.0), segments)


class PostprocessPipelineTests(unittest.TestCase):
    def test_neither_option_returns_normalized_unchanged(self):
        raw = [SimpleNamespace(start=0.0, end=2.0, text="hello world")]
        result = postprocess_segments(raw)
        self.assertEqual(result, [seg(0.0, 2.0, "hello world")])

    def test_duration_uses_uneven_word_times_and_keeps_wordless_cues(self):
        raw = [
            SimpleNamespace(
                start=0.0,
                end=6.0,
                text=" 真的API 3.14，稍後。",
                words=[
                    SimpleNamespace(word=text, start=start, end=end)
                    for text, start, end in (
                        ("真的", 0.2, 0.6),
                        ("API", 0.6, 1.1),
                        (" 3.", 1.2, 1.36),
                        ("14", 1.36, 1.65),
                        ("，", 1.65, 1.7),
                        ("稍後", 4.1, 5.6),
                        ("。", 5.6, 5.6),
                    )
                ],
            ),
            SimpleNamespace(start=6.0, end=9.0, text="wordless cue stays"),
            SimpleNamespace(
                start=9.0,
                end=14.0,
                text="First. Next!",
                words=[
                    SimpleNamespace(word="First.", start=9.2, end=9.7),
                    SimpleNamespace(word="Next!", start=11.0, end=14.0),
                ],
            ),
        ]
        result = postprocess_segments(clamp_to_duration(raw, 12.0), max_subtitle_duration=2.5)
        self.assertEqual(
            [(cue.start, cue.end, cue.text) for cue in result],
            [
                (0.2, 1.7, "真的API 3.14，"),
                (4.1, 5.6, "稍後。"),
                (6.0, 7.5, "wordless cue"),
                (7.5, 9.0, "stays"),
                (9.2, 9.7, "First."),
                (11.0, 12.0, "Next!"),
            ],
        )

    def test_duration_split_holds_brief_tail_cues_until_next_cue_or_audio_end(self):
        raw = [
            SimpleNamespace(
                start=2.5,
                end=5.22,
                text="他們可能不起眼但食物卻十分美味",
                words=[
                    SimpleNamespace(word="他們可能不起眼但食物卻十分", start=2.71, end=4.85),
                    SimpleNamespace(word="美味", start=5.19, end=5.22),
                ],
            ),
            SimpleNamespace(
                start=5.22,
                end=7.94,
                text="下次不妨多留意身邊這樣的小店吧",
                words=[
                    SimpleNamespace(word="下次不妨多留意身邊這樣的小店", start=5.43, end=7.77),
                    SimpleNamespace(word="吧", start=7.91, end=7.94),
                ],
            ),
        ]
        self.assertEqual(
            postprocess_segments(raw, max_subtitle_duration=2.5, audio_duration=8.232),
            [
                seg(2.71, 4.85, "他們可能不起眼但食物卻十分"),
                seg(5.19, 5.43, "美味"),
                seg(5.43, 7.77, "下次不妨多留意身邊這樣的小店"),
                seg(7.91, 8.232, "吧"),
            ],
        )
        self.assertEqual(postprocess_segments(raw, max_subtitle_duration=2.5)[-1], seg(7.91, 7.94, "吧"))

    def test_duration_padding_respects_a_cap_below_half_a_second(self):
        raw = SimpleNamespace(
            start=0.0,
            end=1.03,
            text="Yes.",
            words=[SimpleNamespace(word="Yes.", start=1.0, end=1.03)],
        )
        self.assertEqual(
            postprocess_segments([raw], max_subtitle_duration=0.2, audio_duration=2.0), [seg(1.0, 1.2, "Yes.")]
        )

    def test_incomplete_word_alignment_falls_back_without_dropping_text(self):
        raw = SimpleNamespace(
            start=0.0,
            end=6.0,
            text="first and second",
            words=[SimpleNamespace(word="first", start=0.0, end=1.0)],
        )
        self.assertEqual(
            postprocess_segments([raw], max_subtitle_duration=3.0),
            [seg(0.0, 3.0, "first and"), seg(3.0, 6.0, "second")],
        )


@unittest.skipUnless(segments._segmenter, "Run python native/build.py to compare both segmenters")
class NativeSegmentTests(unittest.TestCase):
    def test_a_timed_cue_calls_both_native_functions(self):
        words = [Word("first", 0.0, 1.0), Word("second", 1.0, 2.0)]
        raw = SimpleNamespace(start=0, end=2, text="first second", words=words)
        with patch.object(segments, "_segmenter", wraps=segments._segmenter) as native:
            result = postprocess_segments([raw], max_subtitle_duration=1.0)
        self.assertEqual(result, [seg(0, 1, "first"), seg(1, 2, "second")])
        native.align_words.assert_called_once()
        native.split_words.assert_called_once()

    def test_measured_cues_preserve_timestamps_text_and_alignment(self):
        parts = [" «", "Hello", "»", " 3.", "14", "，", "\u3000真的", " API", "!", " Next", " sentence."]
        words = [Word(text, i * 0.3, i * 0.3 + 0.35) for i, text in enumerate(parts)]
        words.extend([Word("  ", 4.0, 4.0), Word(" after", 5.0, 5.7), Word(" gap", 5.7, 5.75)])
        raw = SimpleNamespace(start=0.0, end=6.0, text="".join(parts) + " after gap", words=words)
        for limit in (None, 0.4, 1.2, 2.8):
            with self.subTest(limit=limit):
                with patch.object(segments, "_segmenter", None):
                    expected = postprocess_segments([raw], max_subtitle_duration=limit)
                self.assertEqual(postprocess_segments([raw], max_subtitle_duration=limit), expected)

    def test_invalid_alignment_falls_back_as_a_whole_cue(self):
        for second in (
            Word("wrong", 1, 2),
            Word("two", 1, float("nan")),
            Word("two", -1, 2),
            Word("two", 2, 1),
            SimpleNamespace(text="two"),
        ):
            raw = SimpleNamespace(start=0, end=3, text="one two", words=[Word("one", 0, 1), second])
            self.assertEqual(postprocess_segments([raw]), [seg(0, 3, "one two")])

    def test_clause_cuts_and_pause_boundaries_match_the_python_reference(self):
        parts = ["one", " two", " three,", " four", " five", " six.", "七", "，", "八", " ", "九"]
        words = tuple(Word(part, i * 0.25, (i + 1) * 0.25) for i, part in enumerate(parts))
        source = Segment(0, 5, "".join(parts), words)
        for limit in (0.2, 0.5, 1.0, 1.5):
            with self.subTest(limit=limit):
                with patch.object(segments, "_segmenter", None):
                    expected = split_long_segments([source], limit)
                self.assertEqual(split_long_segments([source], limit), expected)


class ClampToDurationTests(unittest.TestCase):
    def test_cue_starting_after_the_audio_end_is_dropped(self):
        # Trailing-silence hallucination: the model kept "speaking" past the file.
        segments = [
            seg(10.0, 14.0, "real closing words"),
            seg(14.5, 16.0, "Thanks for watching and subscribe below"),
        ]
        self.assertEqual(
            clamp_to_duration(segments, 14.2),
            [seg(10.0, 14.0, "real closing words")],
        )

    def test_straddling_cue_is_truncated_to_the_audio_end(self):
        segments = [seg(12.0, 15.0, "the final sentence of the episode")]
        self.assertEqual(clamp_to_duration(segments, 14.0), [seg(12.0, 14.0, "the final sentence of the episode")])

    def test_in_range_cues_are_untouched(self):
        segments = [seg(0.0, 0.4, "Oh"), seg(2.0, 5.0, "welcome back")]
        self.assertEqual(clamp_to_duration(segments, 600.0), segments)

    def test_unknown_or_zero_duration_leaves_segments_untouched(self):
        segments = [seg(10.0, 14.0, "words"), seg(99.0, 120.0, "past the end")]
        self.assertEqual(clamp_to_duration(segments, None), segments)
        self.assertEqual(clamp_to_duration(segments, 0.0), segments)

    def test_real_speech_just_before_the_end_survives_the_clamp(self):
        segments = [seg(598.0, 600.5, "good night everybody")]
        self.assertEqual(clamp_to_duration(segments, 600.0), [seg(598.0, 600.0, "good night everybody")])


class SnapStartToWordsTests(unittest.TestCase):
    def test_first_cue_snaps_to_when_the_first_word_is_spoken(self):
        # Lead-in silence: the model pinned the opening cue to 0:00, but its
        # first word was measured at 2.1.
        item = SimpleNamespace(
            start=0.0,
            end=4.0,
            text="welcome back to the show",
            words=[
                SimpleNamespace(start=2.1, end=2.5, word="welcome"),
                SimpleNamespace(start=2.6, end=3.9, word="show"),
            ],
        )
        snapped = snap_start_to_words(item)
        self.assertEqual(snapped.start, 2.1)
        self.assertEqual(snapped.end, 4.0)
        self.assertEqual(snapped.text, "welcome back to the show")
        self.assertEqual(len(snapped.words), 2)

    def test_without_words_or_without_late_first_word_nothing_changes(self):
        plain = SimpleNamespace(start=0.0, end=3.0, text="hello", words=None)
        self.assertIs(snap_start_to_words(plain), plain)

        # The first word already starts at/before the cue start: nothing to fix.
        at_zero = SimpleNamespace(
            start=0.0, end=3.0, text="hello", words=[SimpleNamespace(start=0.0, end=0.5, word="hello")]
        )
        self.assertIs(snap_start_to_words(at_zero), at_zero)

    def test_a_first_word_at_or_after_the_cue_end_leaves_the_timing_alone(self):
        # Word timestamps can drift to or past their own segment's end. Snapping
        # there would make a zero-length (never shown) or inverted cue, so the
        # segment keeps its own timing.
        for word_start in (3.0, 3.4):
            item = SimpleNamespace(
                start=1.0,
                end=3.0,
                text="late",
                words=[SimpleNamespace(start=word_start, end=3.8, word="late")],
            )
            snapped = snap_start_to_words(item)
            self.assertEqual((snapped.start, snapped.end), (1.0, 3.0))
