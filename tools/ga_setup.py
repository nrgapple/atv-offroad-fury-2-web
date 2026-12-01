#!/usr/bin/env python3
"""Create or update the Fury Remastered Google Analytics 4 property.

Idempotent: finds the property by display name in the given account (or the
only account the credentials can edit), then makes sure it has the web data
stream, the custom dimensions and metrics for the gameplay events mirrored by
web/analytics.js, the key events, and 14-month data retention. Prints the
measurement ID to put in wrangler.jsonc `vars.GA_MEASUREMENT_ID`.

Credentials: an OAuth access token with the analytics.edit scope, taken from
`gcloud auth application-default print-access-token` (set CLOUDSDK_CONFIG to
use a separate gcloud configuration) or from --token-file.
"""
import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

ADMIN = 'https://analyticsadmin.googleapis.com/v1beta'
ADMIN_ALPHA = 'https://analyticsadmin.googleapis.com/v1alpha'
SITE = 'https://furyremastered.com'

# Event parameters sent by web/analytics.js (normalizeEvent) and web/ga.js.
EVENT_DIMENSIONS = {
    'entry': 'Entry (link or menu)', 'mode': 'Game mode', 'activity': 'Activity', 'map': 'Venue',
    'vehicle': 'Vehicle', 'quad': 'Machine', 'device': 'Input device', 'display': 'Display mode',
}
USER_DIMENSIONS = {'device_kind': 'Device kind', 'display_mode': 'Installed app or browser'}
METRICS = {
    'seconds': ('Seconds', 'SECONDS'), 'place': ('Finish place', 'STANDARD'), 'field': ('Field size', 'STANDARD'),
    'laps': ('Laps', 'STANDARD'), 'cpu': ('CPU riders', 'STANDARD'), 'players': ('Players', 'STANDARD'),
}
KEY_EVENTS = ['ride_start', 'race_finish', 'app_installed']


def token(args):
    if args.token_file:
        return open(args.token_file).read().strip()
    return subprocess.run(['gcloud', 'auth', 'application-default', 'print-access-token'], check=True, capture_output=True, text=True).stdout.strip()


class Admin:
    def __init__(self, access_token, quota_project=None):
        self.headers = {'Authorization': f'Bearer {access_token}', 'Content-Type': 'application/json'}
        if quota_project:
            self.headers['x-goog-user-project'] = quota_project

    def call(self, method, url, body=None):
        request = urllib.request.Request(url, method=method, headers=self.headers, data=json.dumps(body).encode() if body is not None else None)
        try:
            with urllib.request.urlopen(request) as response:
                text = response.read().decode()
                return json.loads(text) if text else {}
        except urllib.error.HTTPError as error:
            raise SystemExit(f'{method} {url} failed: {error.code} {error.read().decode()[:800]}')

    def pages(self, url, key):
        items, token_ = [], ''
        while True:
            sep = '&' if '?' in url else '?'
            page = self.call('GET', f'{url}{sep}pageSize=200' + (f'&pageToken={token_}' if token_ else ''))
            items += page.get(key, [])
            token_ = page.get('nextPageToken')
            if not token_:
                return items


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--account', help='accounts/<id> to hold the property (default: the only editable account)')
    parser.add_argument('--name', default='Fury Remastered')
    parser.add_argument('--time-zone', default='America/New_York')
    parser.add_argument('--token-file')
    parser.add_argument('--quota-project', default=os.environ.get('GOOGLE_CLOUD_QUOTA_PROJECT'))
    args = parser.parse_args()
    admin = Admin(token(args), args.quota_project)

    summaries = admin.pages(f'{ADMIN}/accountSummaries', 'accountSummaries')
    account = args.account
    if not account:
        if len(summaries) != 1:
            raise SystemExit('Pick an account with --account: ' + ', '.join(f"{s['account']} ({s.get('displayName')})" for s in summaries))
        account = summaries[0]['account']
    prop = next((p['property'] for s in summaries if s['account'] == account for p in s.get('propertySummaries', []) if p.get('displayName') == args.name), None)
    if prop:
        print(f'Using existing property {prop}')
    else:
        prop = admin.call('POST', f'{ADMIN}/properties', {
            'parent': account, 'displayName': args.name, 'timeZone': args.time_zone, 'currencyCode': 'USD', 'industryCategory': 'GAMES',
        })['name']
        print(f'Created property {prop}')

    streams = admin.pages(f'{ADMIN}/{prop}/dataStreams', 'dataStreams')
    stream = next((s for s in streams if s.get('type') == 'WEB_DATA_STREAM'), None)
    if not stream:
        stream = admin.call('POST', f'{ADMIN}/{prop}/dataStreams', {'type': 'WEB_DATA_STREAM', 'displayName': 'furyremastered.com', 'webStreamData': {'defaultUri': SITE}})
        print(f"Created web stream {stream['name']}")
    measurement_id = stream['webStreamData']['measurementId']

    # Enhanced measurement: page views on history changes, scrolls, outbound
    # clicks, file downloads and site search come free with gtag.js.
    admin.call('PATCH', f"{ADMIN_ALPHA}/{stream['name']}/enhancedMeasurementSettings?updateMask=streamEnabled,scrollsEnabled,outboundClicksEnabled,siteSearchEnabled,videoEngagementEnabled,fileDownloadsEnabled,pageChangesEnabled,formInteractionsEnabled", {
        'streamEnabled': True, 'scrollsEnabled': True, 'outboundClicksEnabled': True, 'siteSearchEnabled': True, 'videoEngagementEnabled': True,
        'fileDownloadsEnabled': True, 'pageChangesEnabled': True, 'formInteractionsEnabled': True,
    })

    have = {d['parameterName'] for d in admin.pages(f'{ADMIN}/{prop}/customDimensions', 'customDimensions')}
    for scope, dims in (('EVENT', EVENT_DIMENSIONS), ('USER', USER_DIMENSIONS)):
        for parameter, name in dims.items():
            if parameter not in have:
                admin.call('POST', f'{ADMIN}/{prop}/customDimensions', {'parameterName': parameter, 'displayName': name, 'scope': scope})
                print(f'Added {scope.lower()} dimension {parameter}')
    have = {m['parameterName'] for m in admin.pages(f'{ADMIN}/{prop}/customMetrics', 'customMetrics')}
    for parameter, (name, unit) in METRICS.items():
        if parameter not in have:
            admin.call('POST', f'{ADMIN}/{prop}/customMetrics', {'parameterName': parameter, 'displayName': name, 'measurementUnit': unit, 'scope': 'EVENT'})
            print(f'Added metric {parameter}')
    have = {k['eventName'] for k in admin.pages(f'{ADMIN}/{prop}/keyEvents', 'keyEvents')}
    for event in KEY_EVENTS:
        if event not in have:
            admin.call('POST', f'{ADMIN}/{prop}/keyEvents', {'eventName': event, 'countingMethod': 'ONCE_PER_EVENT'})
            print(f'Added key event {event}')
    admin.call('PATCH', f'{ADMIN}/{prop}/dataRetentionSettings?updateMask=eventDataRetention,resetUserDataOnNewActivity',
               {'eventDataRetention': 'FOURTEEN_MONTHS', 'resetUserDataOnNewActivity': True})

    print(json.dumps({'property': prop, 'measurementId': measurement_id}))


if __name__ == '__main__':
    sys.exit(main())
