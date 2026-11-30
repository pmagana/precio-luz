#!/bin/sh
# Builds the GitHub Pages landing page into _site/.
# APP_URL: deployed app URL (required). REPO_URL: source code link (optional).
set -eu
: "${APP_URL:?Set APP_URL to the deployed app URL}"
REPO_URL="${REPO_URL:-https://github.com}"

rm -rf _site
mkdir -p _site/icons
cp site/styles.css _site/
cp public/icons/icon.svg public/icons/apple-touch-icon.png _site/icons/
sed -e "s|__APP_URL__|$APP_URL|g" -e "s|__REPO_URL__|$REPO_URL|g" site/index.html > _site/index.html
echo "Built _site/ linking to $APP_URL"
