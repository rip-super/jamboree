# jamboree


test w/ local server:
`pkill -f "tsx watch src/index.ts"; lsof -ti :6006 | xargs kill 2>/dev/null; rm -rf /tmp/jamA /tmp/jamB /tmp/jam-window-a /tmp/jam-window-b && mkdir -p /tmp/jamA /tmp/jamB /tmp/jam-window-a/User /tmp/jam-window-b/User && echo '{"jamboree.serverUrl":"http://localhost:6006"}' | tee /tmp/jam-window-a/User/settings.json > /tmp/jam-window-b/User/settings.json && printf 'hello from A\n' > /tmp/jamA/hello.txt && npm run compile -w extension && (npm run dev -w server &) && sleep 2 && code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir=/tmp/jam-window-a --new-window /tmp/jamA && code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir=/tmp/jam-window-b --new-window /tmp/jamB`

test w/ remote server:
`rm -rf /tmp/jamA /tmp/jamB /tmp/jam-window-a /tmp/jam-window-b && mkdir -p /tmp/jamA /tmp/jamB && printf 'hello from A\n' > /tmp/jamA/hello.txt && npm run compile -w extension && code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir=/tmp/jam-window-a --new-window /tmp/jamA && code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir=/tmp/jam-window-b --new-window /tmp/jamB`

package + install: 
```
cd extension
npx @vscode/vsce package --no-dependencies

code --install-extension jamboree-0.0.1.vsix
```

publish:
`vsce publish --no-dependencies`