"""Values derived from the track-B nonce (homework README · "ค่าที่ได้จาก nonce")."""
import hashlib

NONCE = "01an7lyf64w2"
STUDENT_TAG = "hw-37b-01an7l"
SEED = int(hashlib.sha256(NONCE.encode()).hexdigest()[:8], 16)  # 2152621145


def order(ids, nonce: str = NONCE) -> list:
    """ORDER of the hidden set: ids sorted by sha256(f"{nonce}:{id}")."""
    return sorted(ids, key=lambda i: hashlib.sha256(f"{nonce}:{i}".encode()).hexdigest())


if __name__ == "__main__":
    print(f"NONCE={NONCE} SEED={SEED} TAG={STUDENT_TAG}")
