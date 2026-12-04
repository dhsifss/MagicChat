#!/usr/bin/env python3
"""Bind existing MagicChat document IDs to the configured external MagicDoc.

Flush and stop the old collaborative service before converting legacy snapshots.
Original database states and private files are preserved. Run once per owner,
using an authenticated account with access to the requested document IDs.
"""
import argparse
import json
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]


class APIError(RuntimeError):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--server', required=True)
    parser.add_argument('--email', required=True)
    parser.add_argument('--password-env', default='MAGICCHAT_MIGRATION_PASSWORD')
    parser.add_argument('--ca-cert')
    parser.add_argument('--document-id', action='append', required=True)
    parser.add_argument('--assets-json', help='Offline converter asset map for rich-text images')
    args = parser.parse_args()
    password = os.environ.get(args.password_env)
    if not password:
        parser.error('Password environment variable is empty: ' + args.password_env)
    context = ssl.create_default_context(cafile=args.ca_cert)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    token = None

    def api(path, body=None):
        headers = {'Content-Type': 'application/json', 'X-Dianbao-Mobile-Session': '2', 'Idempotency-Key': str(uuid.uuid4())}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        request = urllib.request.Request(args.server.rstrip('/') + '/api/client' + path, data=None if body is None else json.dumps(body).encode(), headers=headers)
        try:
            with opener.open(request, timeout=90) as response:
                payload = json.load(response)
        except urllib.error.HTTPError as error:
            payload = json.load(error)
            raise APIError(payload.get('error', {}).get('message', 'HTTP ' + str(error.code)), error.code) from error
        if not payload.get('success'):
            raise RuntimeError(payload.get('error', {}).get('message', 'Request failed'))
        return payload['data']

    login = api('/auth/login', {'email': args.email, 'password': password})
    token = login['mobile_session']['token']
    try:
        for document_id in args.document_id:
            document = api('/documents/' + document_id)
            seed = {}
            if document.get('content_engine') == 'yjs':
                try:
                    source = api('/documents/' + document_id + '/external-source')
                except APIError as error:
                    if error.status != 404:
                        raise
                    source = None
                if source is None:
                    result = api('/documents/' + document_id + '/external-session', seed)
                    print(json.dumps({'document_id': document_id, 'remote_key': result['remote_key'], 'state': 'bound'}, ensure_ascii=False))
                    continue
                with tempfile.TemporaryDirectory(prefix='magicchat-document-migration-') as directory:
                    source_path, output_path = Path(directory) / 'source.json', Path(directory) / 'seed.json'
                    source_path.write_text(json.dumps(source)); source_path.chmod(0o600)
                    command = ['node', str(ROOT / 'document-server/dist/external-migrate-cli.js'), str(source_path), str(output_path)]
                    if args.assets_json:
                        command.append(args.assets_json)
                    subprocess.run(command, check=True)
                    seed = json.loads(output_path.read_text())
            result = api('/documents/' + document_id + '/external-session', seed)
            print(json.dumps({'document_id': document_id, 'remote_key': result['remote_key'], 'state': 'bound'}, ensure_ascii=False))
    finally:
        # Session revocation remains coordinated through the public account API.
        try:
            api('/auth/logout', {})
        except (RuntimeError, urllib.error.URLError):
            pass


if __name__ == '__main__':
    main()
