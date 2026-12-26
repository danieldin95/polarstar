"""Python client for the PolarStar and LightStar automation APIs.

    from polar import Polar, PolarError

    ls = Polar("https://127.0.0.1:10010", token="lst_...")
    print(ls.health()["status"])
"""

from .client import Polar
from .errors import PolarError, PolarTimeout

__all__ = ["Polar", "PolarError", "PolarTimeout"]
__version__ = "2.1.2rc0"
