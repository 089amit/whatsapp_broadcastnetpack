import base64
from py_vapid import Vapid01
from cryptography.hazmat.primitives import serialization

v = Vapid01()
v.generate_keys()

private_raw = v.private_key.private_numbers().private_value.to_bytes(32, "big")
public_raw = v.public_key.public_bytes(
    encoding=serialization.Encoding.X962,
    format=serialization.PublicFormat.UncompressedPoint,
)

def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

print("VAPID_PUBLIC_KEY=" + b64url(public_raw))
print("VAPID_PRIVATE_KEY=" + b64url(private_raw))
print("public key length (raw bytes):", len(public_raw))