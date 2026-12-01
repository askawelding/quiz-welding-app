import os
from contextlib import contextmanager
import psycopg
from psycopg.rows import dict_row


def connect():
    # prepare_threshold=None: aman untuk pooler Neon/Supabase (pgbouncer mode transaksi)
    return psycopg.connect(
        os.environ["DATABASE_URL"], row_factory=dict_row, prepare_threshold=None
    )


@contextmanager
def tx():
    """Satu transaksi; commit di akhir blok, rollback jika error."""
    conn = connect()
    try:
        cur = conn.cursor()
        yield cur
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()
