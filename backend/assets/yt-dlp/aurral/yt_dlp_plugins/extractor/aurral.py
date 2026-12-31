"""Keeps one yt-dlp running for Aurral.

Aurral starts `yt-dlp --plugin-dirs <this package> aurral:`. This extractor answers that
URL by reading one JSON request per line from stdin and writing one JSON reply per line to
stdout until stdin closes. Loading as a plugin works in every yt-dlp build, including the
packaged ones that bring their own Python.
"""

import json
import os
import re
import sys
import time

from yt_dlp.extractor.common import InfoExtractor
from yt_dlp.networking import Request

HOME = 'https://www.youtube.com/'
SESSION_SECONDS = 1800
VISITOR = re.compile(r'"visitorData"\s*:\s*"([^"]+)"')
FIELDS = ('id', 'ext', 'title', 'track', 'artist', 'album', 'uploader', 'channel', 'duration')


class AurralIE(InfoExtractor):
    _VALID_URL = r'aurral:(?P<id>anonymous|cookies)$'

    def _start_session(self):
        """Visits YouTube once, so yt-dlp can skip the watch page of every song."""
        ydl = self._downloader
        ydl.cookiejar.clear()
        response = ydl.urlopen(Request(
            HOME, headers={'Accept-Language': 'en-US,en;q=0.9'}, extensions={'timeout': 10}))
        try:
            visitor = VISITOR.search(response.read().decode('utf-8', 'ignore'))
        finally:
            response.close()
        args = ydl.params['extractor_args'].setdefault('youtube', {})
        if visitor:
            args['visitor_data'] = [visitor.group(1)]
        else:
            args.pop('visitor_data', None)
        self._session_at = time.monotonic()

    def _extract_song(self, url, refresh):
        started = self._anonymous and (refresh or self._session_at is None)
        if started:
            self._start_session()
        try:
            return self._downloader.extract_info(url, download=False)
        except Exception as error:
            refused = '403' in str(error) or 'not a bot' in str(error).lower()
            if not self._anonymous or not refused:
                raise
            self._session_at = None
            if started:
                raise
            return self._extract_song(url, True)

    def _answer(self, request):
        info = self._extract_song(request['url'], request.get('refresh'))
        artists = info.get('artists')
        return {
            'ok': True,
            'url': info.get('url'),
            'protocol': info.get('protocol'),
            'filesize': info.get('filesize'),
            'httpHeaders': info.get('http_headers'),
            'info': {
                **{field: info.get(field) for field in FIELDS},
                'artists': artists if isinstance(artists, list) else None,
            },
        }

    def _real_extract(self, url):
        ydl = self._downloader
        self._anonymous = self._match_id(url) == 'anonymous'
        self._session_at = None
        # yt-dlp reads the cookies on first use and writes them back on exit. Aurral deletes
        # its copy once this is ready.
        ydl.cookiejar  # noqa: B018
        ydl.params['cookiefile'] = None
        # Anything else that prints, even another program yt-dlp starts, goes to stderr.
        replies = os.fdopen(os.dup(1), 'w', encoding='utf-8')
        os.dup2(2, 1)

        def send(reply):
            replies.write(json.dumps(reply) + '\n')
            replies.flush()

        send({'ready': True})
        for line in sys.stdin:
            try:
                reply = self._answer(json.loads(line))
            except Exception as error:
                reply = {'ok': False, 'error': str(error)}
            send(reply)
            # An old session still works, so the song above did not wait for a new one.
            if reply['ok'] and self._session_at and time.monotonic() - self._session_at > SESSION_SECONDS:
                try:
                    self._start_session()
                except Exception:
                    self._session_at = None
        return self.playlist_result([], 'aurral')
