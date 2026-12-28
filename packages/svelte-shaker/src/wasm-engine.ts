/**
 * The Rust engine as WebAssembly, for platforms without a prebuilt native addon and for
 * the browser.  Environment-free: the caller loads and compiles the module.  The exports
 * are `engine-scan-native/src/wasm_api.rs`.
 */

/** What the native addon and the WebAssembly module both offer. */
export interface EngineBinding {
  ShakeSession: new () => EngineSession;
  linkGraph: (inputJson: string) => string;
  graphRegressions: (inputJson: string) => string;
}

/** A long-lived session.  `parse` retains the ASTs, `shake` turns them into edits.  The
 * net-win gate of the monomorphization sizes modules inside the engine, so neither calls
 * back into a JS compiler. */
export interface EngineSession {
  parse: (inputJson: string) => string;
  shake: (configJson: string) => string;
}

type Operation = 'link_graph' | 'graph_regressions' | 'session_parse' | 'session_shake';

type EngineExports = Record<Operation, (ptr: number, length: number) => number> & {
  memory: WebAssembly.Memory;
  alloc: (length: number) => number;
  output_ptr: () => number;
  output_len: () => number;
};

export function createWasmEngine(module: WebAssembly.Module): EngineBinding {
  /** A trap or an exhausted stack leaves an instance unusable, so none is shared. */
  const start = (): ((operation: Operation, input: string) => string) => {
    const { exports } = new WebAssembly.Instance(module, unusedImports(module));
    return (operation, input) => call(exports as EngineExports, operation, input);
  };
  return {
    ShakeSession: class {
      readonly #call = start();

      parse(inputJson: string): string {
        return this.#call('session_parse', inputJson);
      }

      shake(configJson: string): string {
        return this.#call('session_shake', configJson);
      }
    },
    linkGraph: (inputJson) => start()('link_graph', inputJson),
    graphRegressions: (inputJson) => start()('graph_regressions', inputJson),
  };
}

function call(engine: EngineExports, operation: Operation, input: string): string {
  const bytes = new TextEncoder().encode(input);
  const ptr = engine.alloc(bytes.length);
  // Any call may grow the memory, which detaches earlier views of it.
  new Uint8Array(engine.memory.buffer, ptr, bytes.length).set(bytes);
  const succeeded = engine[operation](ptr, bytes.length);
  const output = new TextDecoder().decode(
    new Uint8Array(engine.memory.buffer, engine.output_ptr(), engine.output_len()),
  );
  if (!succeeded) throw new Error(output);
  return output;
}

/** oxc's browser compatibility tables ask the host for the date through imports the
 * engine never reaches, but an instance needs a value for each. */
function unusedImports(module: WebAssembly.Module): WebAssembly.Imports {
  const imports: WebAssembly.Imports = {};
  for (const { module: namespace, name } of WebAssembly.Module.imports(module)) {
    (imports[namespace] ??= {})[name] = () => {
      throw new Error(`the engine called the host function ${name}`);
    };
  }
  return imports;
}
