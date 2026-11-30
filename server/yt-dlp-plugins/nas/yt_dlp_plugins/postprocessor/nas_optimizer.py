"""Conservative NAS optimizations; uses the installed yt-dlp's own processing code."""
import contextlib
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
from yt_dlp.utils import PostProcessingError, prepend_extension, replace_extension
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


def can_fuse(ydl, info):
    state = getattr(ydl, '_nas_optimizer', {})
    if not state.get('fuse') or info.get('ext') != 'mp4' or info.get('chapters'):
        return False
    if ydl.params.get('postprocessor_args'):
        return False
    processors = ydl._pps.get('post_process', [])
    if any(pp.pp_key() in ('ModifyChapters', 'EmbedSubtitle', 'SplitChapters', 'VideoConvertor', 'VideoRemuxer') for pp in processors):
        return False
    metadata = [pp for pp in processors if isinstance(pp, FFmpegMetadataPP)]
    return len(metadata) == 1 and metadata[0]._add_metadata


def run_ffmpeg(self, inputs, outputs, **kwargs):
    if not hasattr(self._downloader, '_nas_optimizer'):
        return ORIGINAL_FFMPEG(self, inputs, outputs, **kwargs)
    info = getattr(LOCAL, 'merge_info', None)
    if info is not None and can_fuse(self._downloader, info):
        metadata = next(pp for pp in self._downloader._pps['post_process'] if isinstance(pp, FFmpegMetadataPP))
        tags = list(itertools.chain.from_iterable(metadata._get_metadata_opts(info)))
        # Only claim the step after FFmpeg succeeds. A failed merge must be retryable.
        outputs = [(out, [*opts, *tags]) for out, opts in outputs]
    else:
        info = None
    # yt-dlp adds +faststart after output opts. Override it at its configuration
    # boundary only for known intermediate MP4 stages followed by a metadata rewrite.
    metadata_later = any(isinstance(pp, FFmpegMetadataPP) and pp._add_metadata
                         for pp in self._downloader._pps.get('post_process', []))
    skip_faststart = info is None and metadata_later and self.pp_key() in ('Merger', 'EmbedSubtitle', 'ModifyChapters') and all(
        output and str(output).lower().endswith('.mp4') for output, _ in outputs)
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
    if info is not None:
        info['__nas_metadata_embedded'] = True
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


def run_metadata(self, info):
    if info.pop('__nas_metadata_embedded', False):
        emit('combined', 'Metadata')
        return [], info
    return ORIGINAL_METADATA(self, info)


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
            FFmpegEmbedSubtitlePP.run = optional_step('EmbedSubtitle', ORIGINAL_SUBTITLES)
            FFmpegSubtitlesConvertorPP.run = run_subtitle_conversion
            FFmpegVideoRemuxerPP.run = optional_step('VideoRemuxer', run_remux)
            ModifyChaptersPP.run = optional_step('ModifyChapters', ORIGINAL_CHAPTERS)
            MoveFilesAfterDownloadPP.run = run_move
            INSTALLED = True
        return [], info
