# jamboree


how to run:

u need to run both the server and extension at the same time
at root js `npm install`
them run `npm run dev -w server` to start the server
and them compile the extension `npm run compile -w extension`
then in vscode menu bar or wahtever it is on windows do run and the **RUN WITHOUT DEBUGGING** <-- very important
and then run this for the second window: `code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir="/tmp/jamboree-window2" --new-window` or whatever temp direcotry u want
and then js start typing!!1!11!

*hopefully it works*

alternative command

```
lsof -ti :6006 | xargs kill && rm -rf /tmp/jamA /tmp/jamB && mkdir -p /tmp/jamA /tmp/jamB && npm run compile -w extension && (npm run dev -w server &) && sleep 1 && code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir="/tmp/jam-window-a" --new-window /tmp/jamA && code --extensionDevelopmentPath="$(pwd)/extension" --user-data-dir="/tmp/jam-window-b" --new-window /tmp/jamB
```