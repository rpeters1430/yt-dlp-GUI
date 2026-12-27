"""Conservative NAS optimizations; uses the installed yt-dlp's own processing code."""
import contextlib
import copy
import errno
import shutil
import tempfile
import itertools
import json
import os
import socket
import threading
import time

from yt_dlp.postprocessor.common import PostProcessor
from yt_dlp.utils import ISO639Utils, PostProcessingError, prepend_extension, replace_extension
from yt_dlp.postprocessor.embedthumbnail import EmbedThumbnailPP
from yt_dlp.postprocessor.ffmpeg import (
    FFmpegEmbedSubtitlePP, FFmpegMergerPP, FFmpegMetadataPP, FFmpegPostProcessor,
    FFmpegSubtitlesConvertorPP, FFmpegVideoRemuxerPP,
)
from yt_dlp.postprocessor.modify_chapters import ModifyChaptersPP
from yt_dlp.postprocessor.movefilesafterdownload import MoveFilesAfterDownloadPP

ORIGINAL_FFMPEG = FFmpegPostProcessor.real_run_ffmpeg
ORIGINAL_MERGER = FFmpegMergerPP.run
ORIGINAL_METADATA = FFmpegMetadataPP.run
ORIGINAL_THUMBNAIL = EmbedThumbnailPP.run
ORIGINAL_MOVE = MoveFilesAfterDownloadPP.run
ORIGINAL_SUBTITLES = FFmpegEmbedSubtitlePP.run
ORIGINAL_SUBTITLE_CONVERSION = FFmpegSubtitlesConvertorPP.run
ORIGINAL_REMUX = FFmpegVideoRemuxerPP.run
ORIGINAL_CHAPTERS = ModifyChaptersPP.run
LOCAL = threading.local()
INSTALLED = False


def emit(event, stage, **fields):
    print('YTDLP_NAS ' + json.dumps({'event': event, 'stage': stage, **fields}), flush=True)


@contextlib.contextmanager
def processing_slot(stage):
    if getattr(LOCAL, 'depth', 0):
        yield
        return
    emit('waiting', stage)
    connection = None
    try:
        endpoint = os.environ.get('YTDLP_GUI_PROCESSING_GATE')
        if endpoint:
            port, token = endpoint.split(':', 1)
            connection = socket.create_connection(('127.0.0.1', int(port)), timeout=10)
            connection.settimeout(None)
            connection.sendall((token + '\n').encode())
            response = b''
            while not response.endswith(b'\n') and len(response) < 16:
                chunk = connection.recv(16 - len(response))
                if not chunk:
                    break
                response += chunk
            if response != b'go\n':
                raise RuntimeError('Processing coordinator disconnected')
        LOCAL.depth = 1
        start = time.monotonic()
        emit('started', stage)
        outcome = 'failed'
        try:
            yield
            outcome = 'finished'
        finally:
            emit(outcome, stage, seconds=round(time.monotonic() - start, 3))
    finally:
        LOCAL.depth = 0
        if connection:
            connection.close()


def modify_chapters_will_cut(ydl, info):
    processors = [pp for pp in ydl._pps.get('post_process', []) if isinstance(pp, ModifyChaptersPP)]
    if not processors:
        return False
    for pp in processors:
        chapters = copy.deepcopy(info.get('chapters')) or []
        sponsor_chapters = copy.deepcopy(info.get('sponsorblock_chapters')) or []
        if not chapters and not sponsor_chapters:
            continue
        temp_info = {**info, 'chapters': chapters, 'sponsorblock_chapters': sponsor_chapters}
        pp._fixup_chapters(temp_info)
        chapters, sponsor_chapters = pp._mark_chapters_to_remove(
            temp_info.get('chapters') or [], temp_info.get('sponsorblock_chapters') or [])
        if not chapters and not sponsor_chapters:
            continue
        if not chapters:
            duration = info.get('duration')
            if duration is None:
                return True
            chapters = [{'start_time': 0, 'end_time': duration, 'title': info.get('title')}]
        _, cuts = pp._remove_marked_arrange_sponsors(chapters + sponsor_chapters)
        if cuts:
            return True
    return False


def can_fuse(ydl, info):
    state = getattr(ydl, '_nas_optimizer', {})
    if not state.get('fuse') or info.get('ext') != 'mp4':
        return False
    if ydl.params.get('postprocessor_args'):
        return False
    processors = ydl._pps.get('post_process', [])
    if any(pp.pp_key() in ('SplitChapters', 'VideoConvertor', 'VideoRemuxer') for pp in processors):
        return False
    return True


def can_fuse_metadata(ydl, info):
    if not can_fuse(ydl, info) or modify_chapters_will_cut(ydl, info):
        return False
    metadata = [pp for pp in ydl._pps.get('post_process', []) if isinstance(pp, FFmpegMetadataPP)]
    return len(metadata) == 1 and (metadata[0]._add_metadata or (metadata[0]._add_chapters and bool(info.get('chapters'))))


def collect_subtitle_fusion(ydl, info, start_input_index):
    if not can_fuse(ydl, info):
        return [], [], []
    if not any(isinstance(pp, FFmpegEmbedSubtitlePP) for pp in ydl._pps.get('post_process', [])):
        return [], [], []
    ext = info.get('ext')
    subtitles = info.get('requested_subtitles')
    if not subtitles or ext not in FFmpegEmbedSubtitlePP.SUPPORTED_EXTS:
        return [], [], []

    extra_inputs, extra_opts, embedded_files = [], [], []
    for lang, sub_info in subtitles.items():
        filepath = sub_info.get('filepath', '')
        if not filepath or not os.path.exists(filepath):
            continue
        sub_ext = sub_info.get('ext')
        if sub_ext == 'json' or (ext == 'webm' and sub_ext != 'vtt'):
            continue
        sub_idx = len(extra_inputs)
        input_idx = start_input_index + sub_idx
        extra_inputs.append((filepath, []))
        extra_opts.extend(['-map', f'{input_idx}:0'])
        lang_code = ISO639Utils.short2long(lang) or lang
        extra_opts.extend([f'-metadata:s:s:{sub_idx}', f'language={lang_code}'])
        name = sub_info.get('name')
        if name:
            extra_opts.extend([
                f'-metadata:s:s:{sub_idx}', f'handler_name={name}',
                f'-metadata:s:s:{sub_idx}', f'title={name}',
            ])
        embedded_files.append(filepath)

    if not extra_inputs:
        return [], [], []
    if ext in ('mp4', 'mov', 'm4a'):
        extra_opts.extend(['-dn', '-ignore_unknown', '-c:s', 'mov_text'])
    return extra_inputs, extra_opts, embedded_files


def thumbnail_later(ydl, info):
    if info.get('ext') not in ('mp4', 'm4a', 'm4v', 'mov'):
        return False
    if not any(isinstance(pp, EmbedThumbnailPP) for pp in ydl._pps.get('post_process', [])):
        return False
    return any(t.get('filepath') for t in (info.get('thumbnails') or []))


def run_ffmpeg(self, inputs, outputs, **kwargs):
    if not hasattr(self._downloader, '_nas_optimizer'):
        return ORIGINAL_FFMPEG(self, inputs, outputs, **kwargs)

    merge_info = getattr(LOCAL, 'merge_info', None)
    embed_sub_info = getattr(LOCAL, 'embed_sub_info', None)
    metadata_info = getattr(LOCAL, 'metadata_info', None)
    current_info = merge_info or embed_sub_info or metadata_info

    fused_subs = []
    fused_metadata = False
    chapter_meta_file = None
    extra_inputs = []
    extra_opts = []

    if merge_info is not None:
        sub_inputs, sub_opts, fused_subs = collect_subtitle_fusion(
            self._downloader, merge_info, len(inputs))
        extra_inputs.extend(sub_inputs)
        extra_opts.extend(sub_opts)

    if (merge_info is not None or embed_sub_info is not None) and can_fuse_metadata(self._downloader, current_info):
        metadata = next(pp for pp in self._downloader._pps['post_process'] if isinstance(pp, FFmpegMetadataPP))
        if metadata._add_chapters and current_info.get('chapters'):
            metadata._fixup_chapters(current_info)
            chapter_meta_file = replace_extension(outputs[0][0], 'meta')
            list(metadata._get_chapter_opts(current_info['chapters'], chapter_meta_file))
            meta_idx = len(inputs) + len(extra_inputs)
            extra_inputs.append((chapter_meta_file, []))
            extra_opts.extend(['-map_metadata', str(meta_idx)])
        if metadata._add_metadata:
            extra_opts.extend(itertools.chain.from_iterable(metadata._get_metadata_opts(current_info)))
        fused_metadata = True

    if extra_inputs:
        inputs = [*inputs, *extra_inputs]
    if extra_opts:
        outputs = [(out, [*opts, *extra_opts]) for out, opts in outputs]

    # yt-dlp adds +faststart after output opts. Override it at its configuration
    # boundary for intermediate MP4 stages and when EmbedThumbnail runs later
    # (mutagen shifts the entire mdat payload if moov is already at the front).
    metadata_later = not fused_metadata and any(
        isinstance(pp, FFmpegMetadataPP) and (pp._add_metadata or pp._add_chapters)
        for pp in self._downloader._pps.get('post_process', []))
    cuts_later = current_info is not None and modify_chapters_will_cut(self._downloader, current_info)
    thumb_later = current_info is not None and thumbnail_later(self._downloader, current_info)
    intermediate_mp4 = self.pp_key() in ('Merger', 'EmbedSubtitle', 'ModifyChapters') and (metadata_later or cuts_later)
    skip_faststart = (intermediate_mp4 or thumb_later) and all(
        output and str(output).lower().endswith(('.mp4', '.m4a', '.m4v', '.mov')) for output, _ in outputs)

    original_config = self._configuration_args
    had_override = '_configuration_args' in self.__dict__
    def configuration(executable, keys=None, *args, **kw):
        user = original_config(executable, keys, *args, **kw)
        if skip_faststart and executable == 'ffmpeg' and any(key.startswith('_o') for key in (keys or [])):
            return ['-movflags', '-faststart', *user]
        return user
    self._configuration_args = configuration
    try:
        with processing_slot(self.pp_key()):
            result = ORIGINAL_FFMPEG(self, inputs, outputs, **kwargs)
    finally:
        if had_override:
            self._configuration_args = original_config
        else:
            del self._configuration_args
        if chapter_meta_file:
            with contextlib.suppress(OSError):
                os.unlink(chapter_meta_file)
    if fused_subs:
        merge_info['__nas_subtitles_embedded'] = fused_subs
    if fused_metadata:
        current_info['__nas_metadata_embedded'] = True
    return result


def is_readable(processor, path):
    try:
        return bool(processor.get_metadata_object(path).get('streams'))
    except Exception:
        return False


def optional_step(stage, original):
    """An extra that fails is left out with a warning instead of failing the whole download.

    Only while the media file itself is fine: an unreadable one still fails the job.
    """
    def run(self, info):
        if not hasattr(self._downloader, '_nas_optimizer'):
            return original(self, info)
        path = info['filepath']
        before = {key: info[key] for key in ('chapters', 'duration', 'ext', 'format') if key in info}
        try:
            return original(self, info)
        except Exception as error:
            if not is_readable(self, path):
                raise
            # yt-dlp found an output an earlier run may already have cut; only a fresh download
            # can tell, and the app does that when this error reaches it.
            if stage == 'ModifyChapters' and not info.get('__real_download'):
                raise
            info.update(before)
            with contextlib.suppress(OSError):
                os.unlink(prepend_extension(path, 'temp'))
            self.report_warning(f'{stage} failed and was left out: {error}')
            emit('skipped', stage)
            return [], info
    return run


def run_subtitle_conversion(self, info):
    """Convert one language at a time, dropping any the site sent broken."""
    subtitles = info.get('requested_subtitles')
    if not hasattr(self._downloader, '_nas_optimizer') or not subtitles:
        return ORIGINAL_SUBTITLE_CONVERSION(self, info)
    to_delete = []
    for language in list(subtitles):
        single = {**info, 'requested_subtitles': {language: subtitles[language]}}
        try:
            converted, _ = ORIGINAL_SUBTITLE_CONVERSION(self, single)
            result = single['requested_subtitles'][language].get('filepath')
            # What ffmpeg makes of something that isn't subtitles, such as an error page.
            if result and os.path.exists(result) and not os.path.getsize(result):
                raise PostProcessingError('the file holds no subtitles')
        except Exception as error:
            path = subtitles.pop(language)['filepath']
            for file in (path, replace_extension(path, self.format)):
                info['__files_to_move'].pop(file, None)
                with contextlib.suppress(OSError):
                    os.unlink(file)
            self.report_warning(f'Left out the {language} subtitles, which could not be converted: {error}')
            emit('skipped', 'EmbedSubtitle')
        else:
            subtitles[language] = single['requested_subtitles'][language]
            to_delete.extend(converted)
    return to_delete, info


def run_merger(self, info):
    LOCAL.merge_info = info
    try:
        return ORIGINAL_MERGER(self, info)
    finally:
        LOCAL.merge_info = None


def run_embed_subtitle(self, info):
    embedded = info.pop('__nas_subtitles_embedded', None)
    if embedded is not None:
        emit('combined', 'EmbedSubtitle')
        files_to_delete = [] if self._already_have_subtitle else embedded
        return files_to_delete, info
    LOCAL.embed_sub_info = info
    try:
        return ORIGINAL_SUBTITLES(self, info)
    finally:
        LOCAL.embed_sub_info = None


def run_metadata(self, info):
    if info.pop('__nas_metadata_embedded', False):
        emit('combined', 'Metadata')
        return [], info
    LOCAL.metadata_info = info
    try:
        return ORIGINAL_METADATA(self, info)
    finally:
        LOCAL.metadata_info = None


def is_known_image(path):
    with open(path, 'rb') as image:
        head = image.read(12)
    return (head.startswith((b'\xff\xd8\xff', b'\x89PNG\r\n\x1a\n'))
            or (head[:4] == b'RIFF' and head[8:] == b'WEBP'))


def fix_thumbnail(self, info):
    """Convert a thumbnail yt-dlp can't embed, going by its content. False if it can't be read.

    Asked by an impersonated browser, some sites answer an image URL with AVIF. yt-dlp saves it
    as .jpg and then can't embed it.
    """
    entry = next((t for t in reversed(info.get('thumbnails') or []) if t.get('filepath')), None)
    path = entry and entry['filepath']
    if not path or not os.path.exists(path) or is_known_image(path):
        return True
    fixed = replace_extension(path, 'png')
    temporary = prepend_extension(fixed, 'converted')
    try:
        # -update 1: a % in the title is part of the name, not a frame number pattern.
        self.real_run_ffmpeg([(path, [])], [(temporary, ['-frames:v', '1', '-update', '1'])])
        os.replace(temporary, fixed)
    except (PostProcessingError, OSError) as error:
        self.report_warning(f'Skipped embedding the thumbnail: could not convert the image the site sent ({error})')
        with contextlib.suppress(OSError):
            os.unlink(temporary)
        if not self._already_have_thumbnail:
            self._delete_downloaded_files(path, info=info)
        emit('skipped', 'EmbedThumbnail')
        return False
    if fixed != path:
        os.unlink(path)
        entry['filepath'] = fixed
        moves = info.get('__files_to_move', {})
        if path in moves:
            moves[fixed] = replace_extension(moves.pop(path), 'png')
    return True


def run_thumbnail(self, info):
    if not hasattr(self._downloader, '_nas_optimizer'):
        return ORIGINAL_THUMBNAIL(self, info)
    with processing_slot('EmbedThumbnail'):
        if not fix_thumbnail(self, info):
            return [], info
        try:
            return ORIGINAL_THUMBNAIL(self, info)
        except Exception:
            # Nothing will use the image now.
            if not self._already_have_thumbnail:
                self._delete_downloaded_files(
                    *(t.get('filepath') for t in info.get('thumbnails') or []), info=info)
            raise


def run_remux(self, info):
    """TS can't hold every codec, and ffmpeg drops what doesn't fit without an error."""
    if hasattr(self._downloader, '_nas_optimizer') and self.mapping == 'ts' and info['ext'] != 'ts':
        streams = self.get_metadata_object(info['filepath'])['streams']
        video = {s.get('codec_name') for s in streams if s.get('codec_type') == 'video'}
        unsupported = video - {'h264', 'hevc', 'mpeg2video', 'mpeg4'}
        if unsupported:
            raise PostProcessingError(f'TS files cannot hold {", ".join(map(str, unsupported))} video')
    return ORIGINAL_REMUX(self, info)


def atomic_move(source, destination):
    """Publish a cross-volume copy only when complete, retaining the source on failure."""
    try:
        os.replace(source, destination)
        return
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
    parent = os.path.dirname(os.path.abspath(destination))
    fd, temporary = tempfile.mkstemp(prefix='.nas-transfer-', suffix='.part', dir=parent)
    os.close(fd)
    try:
        shutil.copy2(source, temporary)
        with open(temporary, 'rb') as copied:
            os.fsync(copied.fileno())
        os.replace(temporary, destination)
        os.unlink(source)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def run_move(self, info):
    if not hasattr(self._downloader, '_nas_optimizer'):
        return ORIGINAL_MOVE(self, info)
    with processing_slot('MoveFiles'):
        if not self._downloader.params.get('paths', {}).get('temp'):
            return ORIGINAL_MOVE(self, info)
        # The standard mover removes an existing destination before copying. With an SSD
        # workspace, publish atomically so a failed/ENOSPC copy cannot destroy that file.
        directory, name = os.path.split(info['filepath'])
        finaldir = info.get('__finaldir', directory)
        finalpath = os.path.join(finaldir, name)
        if self._downloaded:
            info['__files_to_move'][info['filepath']] = finalpath
        for source, destination in info['__files_to_move'].items():
            destination = destination or os.path.join(finaldir, os.path.basename(source))
            if os.path.abspath(source) == os.path.abspath(destination):
                continue
            if not os.path.exists(source):
                self.report_warning(f'File "{source}" cannot be found')
                continue
            if os.path.exists(destination) and not self.get_param('overwrites', True):
                self.report_warning(f'Cannot move "{source}": "{destination}" already exists')
                continue
            try:
                os.makedirs(os.path.dirname(os.path.abspath(destination)), exist_ok=True)
                atomic_move(source, destination)
            except OSError as error:
                raise PostProcessingError(f'Unable to save final file: {error}') from error
        info['filepath'] = finalpath
        return [], info


class NasOptimizerPP(PostProcessor):
    def __init__(self, downloader=None, fuse='false'):
        super().__init__(downloader)
        self.fuse = str(fuse).lower() in ('true', '1', 'yes')

    def run(self, info):
        global INSTALLED
        self._downloader._nas_optimizer = {'fuse': self.fuse}
        if not INSTALLED:
            FFmpegPostProcessor.real_run_ffmpeg = run_ffmpeg
            FFmpegMergerPP.run = run_merger
            FFmpegMetadataPP.run = optional_step('Metadata', run_metadata)
            EmbedThumbnailPP.run = optional_step('EmbedThumbnail', run_thumbnail)
            FFmpegEmbedSubtitlePP.run = optional_step('EmbedSubtitle', run_embed_subtitle)
            FFmpegSubtitlesConvertorPP.run = run_subtitle_conversion
            FFmpegVideoRemuxerPP.run = optional_step('VideoRemuxer', run_remux)
            ModifyChaptersPP.run = optional_step('ModifyChapters', ORIGINAL_CHAPTERS)
            MoveFilesAfterDownloadPP.run = run_move
            INSTALLED = True
        return [], info
