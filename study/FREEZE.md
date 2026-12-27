# Prediction record

The protocol and blind attempts were frozen in chat before the first-pair scoring run. The attempt file uses a single substitution on 54675 to keep a name from the task instruction out of the public file. Task 55877 had no instruction text. Its attempt uses the first input layout alone. No model was called through a paid API.

**Change to step 4.** The GitHub integration denied write access and the editor was unavailable. Before viewing held-out outcomes, the project owner approved a private Library archive plus a SHA-256 posted in the same chat. The protocol text is preserved unchanged. This is a private timestamped record. It is weaker evidence of timing than a public preregistration. The predictions file includes hashes of the code, protocol, package lock and attempts. Its own digest is below.

```
f4a2a00b8dbd9c832272fd7d5d0f6349eb015df517b21f9d072d96af6ba239e1  study/predictions.json
```

To replay the predictions, start from commit b75f8e32db08a9a55205db822c35ff7b4f618170 of [forepbench-eval](https://github.com/keeganarko/forepbench-eval), with these files under study/. Use Python 3.12, openpyxl 3.1.5, Node 24, a clean build and the archive in PROTOCOL.md. All data stays on disk locally. The original workbooks are excluded from this distribution.

```sh
npm ci --ignore-scripts
npm run build
python -m pip install openpyxl==3.1.5
node study/run.mjs predict "$ARCHIVE" > /tmp/spreadsheetbench-predictions.json
cmp /tmp/spreadsheetbench-predictions.json study/predictions.json
```
