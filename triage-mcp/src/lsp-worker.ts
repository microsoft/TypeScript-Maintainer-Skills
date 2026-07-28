import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

interface WorkerInput {
  compilerModule: string;
  workspaceRoot: string;
  projectDirectory: string;
  request: {
    kind:
      | "diagnostics"
      | "hover"
      | "completion"
      | "definition"
      | "references"
      | "rename"
      | "documentSymbols"
      | "formatting";
    file?: string;
    line?: number;
    character?: number;
    newName?: string;
  };
}

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function collectFiles(root: string): string[] {
  const files: string[] = [];
  const queue = [root];
  while (queue.length > 0 && files.length < 10_000) {
    const current = queue.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (
        entry.name === ".git" ||
        entry.name === ".triage" ||
        entry.name === ".triage-npm-cache" ||
        entry.name === ".triage-yarn-cache" ||
        entry.name === "node_modules"
      ) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else if (
        entry.isFile() &&
        [".ts", ".tsx", ".js", ".jsx", ".json"].includes(extname(entry.name))
      ) {
        files.push(full);
      }
    }
  }
  return files;
}

function flattenMessage(ts: any, messageText: unknown): string {
  return ts.flattenDiagnosticMessageText(messageText, "\n");
}

async function main(): Promise<void> {
  const input = JSON.parse(readFileSync(0, "utf8")) as WorkerInput;
  const workspaceRoot = realpathSync(input.workspaceRoot);
  const projectDirectory = realpathSync(input.projectDirectory);
  if (!contained(workspaceRoot, projectDirectory)) {
    throw new Error("Project directory escaped workspace");
  }
  const compilerModule = realpathSync(input.compilerModule);
  const compilerRoot = realpathSync(resolve(compilerModule, "..", ".."));
  const ts = (await import(pathToFileURL(compilerModule).href)).default;
  const files = collectFiles(projectDirectory);
  const versions = new Map(files.map((file) => [file, "1"]));
  const allowedRead = (path: string): boolean => {
    try {
      const real = realpathSync(path);
      return contained(workspaceRoot, real) || contained(compilerRoot, real);
    } catch {
      return false;
    }
  };
  const compilerOptions = {
    allowJs: true,
    checkJs: false,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
  };
  const host = {
    getScriptFileNames: () => files,
    getScriptVersion: (fileName: string) => versions.get(fileName) ?? "1",
    getScriptSnapshot: (fileName: string) => {
      if (!allowedRead(fileName)) return undefined;
      try {
        return ts.ScriptSnapshot.fromString(readFileSync(fileName, "utf8"));
      } catch {
        return undefined;
      }
    },
    getCurrentDirectory: () => projectDirectory,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: (options: unknown) =>
      ts.getDefaultLibFilePath(options),
    fileExists: (fileName: string) => allowedRead(fileName),
    readFile: (fileName: string) =>
      allowedRead(fileName) ? readFileSync(fileName, "utf8") : undefined,
    readDirectory: (
      path: string,
      extensions?: readonly string[],
      exclude?: readonly string[],
      include?: readonly string[],
      depth?: number,
    ) =>
      allowedRead(path)
        ? ts.sys.readDirectory(path, extensions, exclude, include, depth)
        : [],
    directoryExists: (path: string) => {
      if (!allowedRead(path)) return false;
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    getDirectories: (path: string) =>
      allowedRead(path) ? ts.sys.getDirectories(path) : [],
  };
  const service = ts.createLanguageService(
    host,
    ts.createDocumentRegistry(),
  );
  const request = input.request;
  let fileName: string | undefined;
  if (request.file) {
    const candidate = resolve(projectDirectory, request.file);
    fileName = realpathSync(candidate);
    if (!contained(projectDirectory, fileName) || !files.includes(fileName)) {
      throw new Error("Request file is outside the project or unsupported");
    }
  }
  const position = (): number => {
    if (!fileName) throw new Error("This request requires a file");
    const source = service.getProgram()?.getSourceFile(fileName);
    if (!source) throw new Error("File is not part of the language-service program");
    const line = request.line ?? 0;
    const character = request.character ?? 0;
    if (line < 0 || character < 0) throw new Error("Position must be non-negative");
    return source.getPositionOfLineAndCharacter(line, character);
  };
  const span = (file: string, textSpan: { start: number; length: number }) => {
    const source = service.getProgram()?.getSourceFile(file);
    if (!source) return { start: textSpan.start, length: textSpan.length };
    const start = source.getLineAndCharacterOfPosition(textSpan.start);
    const end = source.getLineAndCharacterOfPosition(
      textSpan.start + textSpan.length,
    );
    return { start, end, offset: textSpan.start, length: textSpan.length };
  };

  let result: unknown;
  switch (request.kind) {
    case "diagnostics": {
      const targetFiles = fileName ? [fileName] : files;
      result = targetFiles.flatMap((file) =>
        [
          ...service.getSyntacticDiagnostics(file),
          ...service.getSemanticDiagnostics(file),
          ...service.getSuggestionDiagnostics(file),
        ].map((diagnostic: any) => ({
          file: relative(projectDirectory, file).replaceAll("\\", "/"),
          code: diagnostic.code,
          category: ts.DiagnosticCategory[diagnostic.category],
          message: flattenMessage(ts, diagnostic.messageText),
          ...(diagnostic.start !== undefined && diagnostic.length !== undefined
            ? { range: span(file, { start: diagnostic.start, length: diagnostic.length }) }
            : {}),
        })),
      );
      break;
    }
    case "hover": {
      const item = service.getQuickInfoAtPosition(fileName!, position());
      result = item
        ? {
            kind: item.kind,
            kindModifiers: item.kindModifiers,
            display: ts.displayPartsToString(item.displayParts),
            documentation: ts.displayPartsToString(item.documentation),
            range: span(fileName!, item.textSpan),
          }
        : null;
      break;
    }
    case "completion": {
      const completions = service.getCompletionsAtPosition(
        fileName!,
        position(),
        {},
      );
      result =
        completions?.entries.slice(0, 500).map((entry: any) => ({
          name: entry.name,
          kind: entry.kind,
          sortText: entry.sortText,
          source: entry.source,
          insertText: entry.insertText,
        })) ?? [];
      break;
    }
    case "definition": {
      result =
        service.getDefinitionAtPosition(fileName!, position())?.map((item: any) => ({
          file: relative(projectDirectory, item.fileName).replaceAll("\\", "/"),
          range: span(item.fileName, item.textSpan),
          name: item.name,
          kind: item.kind,
        })) ?? [];
      break;
    }
    case "references": {
      result =
        service.getReferencesAtPosition(fileName!, position())?.map((item: any) => ({
          file: relative(projectDirectory, item.fileName).replaceAll("\\", "/"),
          range: span(item.fileName, item.textSpan),
          isWriteAccess: item.isWriteAccess,
          isDefinition: item.isDefinition,
        })) ?? [];
      break;
    }
    case "rename": {
      if (!request.newName || !/^[$_\p{ID_Start}][$_\u200C\u200D\p{ID_Continue}]*$/u.test(request.newName)) {
        throw new Error("newName must be a valid identifier");
      }
      const renameInfo = service.getRenameInfo(fileName!, position(), {
        allowRenameOfImportPath: false,
      });
      if (!renameInfo.canRename) {
        result = { canRename: false, reason: renameInfo.localizedErrorMessage };
        break;
      }
      result = {
        canRename: true,
        newName: request.newName,
        changes:
          service.findRenameLocations(
            fileName!,
            position(),
            false,
            false,
            true,
          )?.map((item: any) => ({
            file: relative(projectDirectory, item.fileName).replaceAll("\\", "/"),
            offset: item.textSpan.start,
            length: item.textSpan.length,
            range: span(item.fileName, item.textSpan),
            newText: request.newName,
          })) ?? [],
      };
      break;
    }
    case "documentSymbols": {
      const tree = service.getNavigationTree(fileName!);
      const convert = (item: any): unknown => ({
        text: item.text,
        kind: item.kind,
        kindModifiers: item.kindModifiers,
        spans: item.spans.map((itemSpan: any) => span(fileName!, itemSpan)),
        childItems: item.childItems?.map(convert) ?? [],
      });
      result = convert(tree);
      break;
    }
    case "formatting": {
      result = service
        .getFormattingEditsForDocument(fileName!, {
          indentSize: 2,
          tabSize: 2,
          newLineCharacter: "\n",
          convertTabsToSpaces: true,
          indentStyle: ts.IndentStyle.Smart,
          insertSpaceAfterCommaDelimiter: true,
          insertSpaceAfterSemicolonInForStatements: true,
          insertSpaceBeforeAndAfterBinaryOperators: true,
          insertSpaceAfterKeywordsInControlFlowStatements: true,
          insertSpaceAfterFunctionKeywordForAnonymousFunctions: true,
          insertSpaceBeforeFunctionParenthesis: false,
          insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis: false,
          insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
          insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
          insertSpaceAfterOpeningAndBeforeClosingTemplateStringBraces: false,
          insertSpaceAfterOpeningAndBeforeClosingJsxExpressionBraces: false,
          insertSpaceAfterTypeAssertion: false,
          placeOpenBraceOnNewLineForFunctions: false,
          placeOpenBraceOnNewLineForControlBlocks: false,
          semicolons: ts.SemicolonPreference.Insert,
        })
        .map((edit: any) => ({
          file: relative(projectDirectory, fileName!).replaceAll("\\", "/"),
          offset: edit.span.start,
          length: edit.span.length,
          range: span(fileName!, edit.span),
          newText: edit.newText,
        }));
      break;
    }
  }
  process.stdout.write(JSON.stringify({ result, fileCount: files.length }));
}

await main();
