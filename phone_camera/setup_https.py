# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Local TLS maintenance. Reuse the trusted CA; renew only the server certificate."""
import datetime, ipaddress, json, socket, uuid
from pathlib import Path
from cryptography import x509
from cryptography.x509.oid import NameOID, ExtendedKeyUsageOID
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa, padding
ROOT=Path(__file__).resolve().parent
UTC=datetime.timezone.utc

def addresses():
    nets=[ipaddress.ip_network(n) for n in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')]
    found={'127.0.0.1'}
    for row in socket.getaddrinfo(socket.gethostname(),None,socket.AF_INET):
        ip=ipaddress.ip_address(row[4][0])
        if any(ip in net for net in nets):found.add(str(ip))
    return sorted(found)

def atomic(path,data):
    temp=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp');temp.write_bytes(data);temp.replace(path)

def public(key):
    return key.public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo)

def ensure(dest=None, hosts=None, now=None):
    dest=Path(dest or ROOT/'certs');dest.mkdir(parents=True,exist_ok=True)
    now=now or datetime.datetime.now(UTC);hosts=sorted(set(hosts or addresses())|{'127.0.0.1'})
    ca_path=dest/'root-ca.pem';key_path=dest/'root-key.pem'
    if ca_path.exists()!=key_path.exists():raise RuntimeError('Local CA is incomplete. Restore its original certificate/key; do not replace the trusted CA.')
    if not ca_path.exists() and any((dest/name).exists() for name in ('root-ca.cer','server.pem','server-key.pem')):
        raise RuntimeError('Existing trust files found but original CA is missing. Restore the CA instead of silently replacing phone trust.')
    if ca_path.exists():
        ca=x509.load_pem_x509_certificate(ca_path.read_bytes())
        ca_key=serialization.load_pem_private_key(key_path.read_bytes(),password=None)
        if public(ca.public_key())!=public(ca_key.public_key()):raise RuntimeError('Local CA key does not match its certificate.')
        if ca.not_valid_after_utc<=now+datetime.timedelta(days=7):raise RuntimeError('Local CA is expiring; user-assisted trust renewal is required.')
    else:
        ca_key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'PhonePilot Local CA')])
        ca=(x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-datetime.timedelta(days=1)).not_valid_after(now+datetime.timedelta(days=3650))
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()),critical=False)
            .add_extension(x509.BasicConstraints(ca=True,path_length=0),critical=True)
            .add_extension(x509.KeyUsage(False,False,False,False,False,True,True,False,False),critical=True).sign(ca_key,hashes.SHA256()))
        atomic(key_path,ca_key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
        atomic(ca_path,ca.public_bytes(serialization.Encoding.PEM))
    if not (dest/'root-ca.cer').exists():atomic(dest/'root-ca.cer',ca.public_bytes(serialization.Encoding.DER))
    server_key_path=dest/'server-key.pem'
    if server_key_path.exists():server_key=serialization.load_pem_private_key(server_key_path.read_bytes(),password=None)
    else:
        server_key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        atomic(server_key_path,server_key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
    reason='missing';server=None
    if (dest/'server.pem').exists():
        try:
            server=x509.load_pem_x509_certificate((dest/'server.pem').read_bytes())
            ca.public_key().verify(server.signature,server.tbs_certificate_bytes,padding.PKCS1v15(),server.signature_hash_algorithm)
            covered={str(ip) for ip in server.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.IPAddress)}
            if public(server.public_key())!=public(server_key.public_key()):reason='key_mismatch'
            elif not set(hosts)<=covered:reason='address_changed'
            elif server.not_valid_after_utc<=now+datetime.timedelta(days=7) or server.not_valid_before_utc>now:reason='renewal_due'
            else:reason=None
        except Exception:reason='invalid_certificate'
    if reason:
        name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'PhonePilot LAN Camera')])
        server=(x509.CertificateBuilder().subject_name(name).issuer_name(ca.subject).public_key(server_key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-datetime.timedelta(days=1)).not_valid_after(min(now+datetime.timedelta(days=90),ca.not_valid_after_utc))
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()),critical=False)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(ip)) for ip in hosts]+[x509.DNSName('localhost')]),critical=False)
            .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=False)
            .add_extension(x509.KeyUsage(True,False,True,False,False,False,False,False,False),critical=True).sign(ca_key,hashes.SHA256()))
        atomic(dest/'server.pem',server.public_bytes(serialization.Encoding.PEM))
    result={'hosts':hosts,'expires':server.not_valid_after_utc.isoformat(),'ca_sha256':ca.fingerprint(hashes.SHA256()).hex(),
        'server_sha256':server.fingerprint(hashes.SHA256()).hex(),'changed':bool(reason),'reason':reason,'system_trust_modified':False}
    atomic(dest/'info.json',json.dumps(result,indent=2).encode())
    return result

if __name__=='__main__':print(json.dumps(ensure(),indent=2))
