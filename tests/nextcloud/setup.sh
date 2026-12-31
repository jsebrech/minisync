#!/bin/sh
# Prepares a Nextcloud for the tests. Runs in the container, after the installation (as the user of the web server).
# Fixed passwords are fine here: the server can only be reached from this computer.
set -e
cd /var/www/html
occ() { php occ "$@"; }

# the add-on, as released, which lets the test page use the files (origins) and the links (files_sharing_origins)
tar xzf /tmp/webapppassword.tar.gz -C custom_apps
occ app:enable webapppassword
occ config:app:set webapppassword origins --value "$TEST_ORIGIN"
occ config:app:set webapppassword files_sharing_origins --value "$TEST_ORIGIN"

for user in alice bob; do
    OC_PASS="$user-test-password" occ user:add --password-from-env "$user"
done

# otherwise tests with links that don't work block the ones after them (the test that needs it turns it on)
occ config:system:set auth.bruteforce.protection.enabled --type boolean --value false
