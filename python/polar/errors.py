"""Exceptions raised by polar-sdk."""


class PolarError(Exception):
    """A failed PolarStar or LightStar API call.

    ``status`` is the HTTP status (0 for connection errors), ``code`` is the
    stable error code from the v1 error envelope (for example ``invalid_name``
    or ``forbidden``) and ``message`` is the human readable text from the
    server.
    """

    def __init__(self, status, code, message):
        self.status = int(status)
        self.code = code or "http_error"
        self.message = message or ""
        super().__init__("HTTP %s %s: %s" % (self.status, self.code, self.message))

    @property
    def forbidden(self):
        return self.status == 403

    @property
    def not_found(self):
        return self.status == 404


class PolarTimeout(Exception):
    """A wait helper ran out of time.

    ``last`` holds the last response seen, which is usually enough to explain
    why the resource never became ready.
    """

    def __init__(self, message, last=None):
        self.last = last
        super().__init__(message)
