// This script is evaluated in the Node.js debug runtime via Runtime.evaluate
// (awaitPromise: true). It starts a dependency-free WebSocket server (RFC 6455
// subset) INSIDE the target process and returns { port, token, pid } to the
// bootstrapping party. After bootstrap, all construction traffic moves off CDP
// onto this channel; CDP is bootstrap-only.
//
// Protocol: one JSON message per WS frame.
//   → { id, op, params }
//   ← { id, ok: true, result } | { id, ok: false, error: { message, stack } }
// Auth: the session token must be presented as ?token=... during the WS
// handshake; it crosses the wire exactly once, as this script's CDP result.
//
// Ops: ping | define | swap | instantiate | eval | list | traceSubscribe | traceUnsubscribe
//       | patch | rollback | patched
// patch {path, body} replaces an EXISTING type's construct handler in place
// (option B-by-path): the raw descriptor is reached via
// lookup(path).subtypes[SymbolParentType] — NEVER defineProperty on the
// TypeProxy, it lands on core's SHARED InstanceCreator (probe D). The
// original factory is saved once per path per session; rollback re-installs
// it exactly. Works for root and subtype paths of the app's own types.
// Types defined here are BORN SHIMMED: mnemonica keeps a stable shell
// constructor whose `impl` lives in this script's closure; `swap` reassigns
// `impl`. Only session-born types are swappable — no re-definition of
// pre-existing types, ever.
//
// traceSubscribe turns the channel into a PUSH trace source: the script
// registers dive edge-lifecycle hooks (enter, and create where the target's
// dive supports it) and every subscribed socket receives unsolicited
// { op: 'trace', params: { edges } } frames, flushed on a short timer.
// Edges are mapped JSON-safe exactly like cdp-scripts/dive-trace.js.

(async () => {
	try {
		// Canonical prelude, generalized to a require factory: same three tiers
		// as every cdp-script (mainModule.require → getBuiltinModule +
		// createRequire → dynamic import last resort), but this script needs
		// node builtins too, not only mnemonica. Never a bare require.
		var targetRequire;
		if (process.mainModule && process.mainModule.require) {
			targetRequire = process.mainModule.require.bind(process.mainModule);
		} else if (typeof process.getBuiltinModule === 'function') {
			var nodeModule = process.getBuiltinModule('node:module');
			targetRequire = nodeModule.createRequire(process.cwd() + '/__strategy_cwd__.js');
		} else {
			var moduleNs = await import('node:module');
			var moduleBuiltin = moduleNs.default || moduleNs;
			targetRequire = moduleBuiltin.createRequire(process.cwd() + '/__strategy_cwd__.js');
		}

		var mnemonica = targetRequire('mnemonica');
		var http = targetRequire('http');
		var crypto = targetRequire('crypto');

		// Idempotent bootstrap: a second evaluate returns the running channel
		if (global.__strategyWS && global.__strategyWS.listening) {
			var running = global.__strategyWS;
			return {
				success: true,
				alreadyRunning: true,
				port: running.port,
				token: running.token,
				pid: process.pid,
			};
		}

		var token = crypto.randomBytes(24).toString('hex');
		// Mount/role options — self-hosted path only (startStrategyClient sets
		// them through global.__strategyWSOptions); the CDP path never does:
		// full ops, own ephemeral listener. role: 'observer' = traces only
		// (write ops refused), 'debug' = hot-swap tools only (trace ops
		// refused), no role = full surface (today's behaviour).
		var opts = global.__strategyWSOptions || {};
		var role = opts.role || null;
		var mountServer = opts.server || null;
		var mountPath = opts.path || '/strategy';
		// attach:false — the app takes the upgrade handler (exposed as
		// upgradeHandler) and passes it to ITS OWN upgrade decision point
		// (infer-debug's appUpgradeHandler), so nothing double-claims the
		// socket. Mounted mode only; standalone has nothing else to hand
		// the socket to.
		var selfAttach = opts.attach !== false;
		// Session registry: full type path → swap handle. Lives in this
		// closure; dies with the process, exactly like the shim impls.
		var registry = new Map();

		// Live-patch registry: full type path → { original, patches }.
		// Originals are saved ONCE per path per session, so rollback always
		// restores the true pre-patch factory. Dies with the process.
		var patchedRegistry = new Map();

		var WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
		var MAX_MESSAGE = 16 * 1024 * 1024;

		function acceptKey (key) {
			var hash = crypto.createHash('sha1');
			hash.update(key + WS_GUID);
			return hash.digest('base64');
		}

		function encodeFrame (opcode, payload) {
			var header;
			var len = payload.length;
			if (len < 126) {
				header = Buffer.from([0x80 | opcode, len]);
			} else if (len < 65536) {
				header = Buffer.alloc(4);
				header[0] = 0x80 | opcode;
				header[1] = 126;
				header.writeUInt16BE(len, 2);
			} else {
				header = Buffer.alloc(10);
				header[0] = 0x80 | opcode;
				header[1] = 127;
				header.writeBigUInt64BE(BigInt(len), 2);
			}
			return Buffer.concat([header, payload]);
		}

		function encodeText (str) {
			return encodeFrame(0x1, Buffer.from(str, 'utf8'));
		}

		// Per-socket frame parser: handles masking, extended lengths,
		// fragmentation, ping/pong and close. Messages over MAX_MESSAGE or
		// unmasked client frames kill the connection.
		function makeFrameParser (onMessage, onClose, sendPong) {
			var buf = Buffer.alloc(0);
			var fragments = [];
			return function onData (chunk) {
				buf = Buffer.concat([buf, chunk]);
				while (true) {
					if (buf.length < 2) {
						return;
					}
					var b1 = buf[0];
					var b2 = buf[1];
					var fin = (b1 & 0x80) !== 0;
					var opcode = b1 & 0x0f;
					var masked = (b2 & 0x80) !== 0;
					var len = b2 & 0x7f;
					var offset = 2;
					if (len === 126) {
						if (buf.length < offset + 2) {
							return;
						}
						len = buf.readUInt16BE(offset);
						offset += 2;
					} else if (len === 127) {
						if (buf.length < offset + 8) {
							return;
						}
						var big = buf.readBigUInt64BE(offset);
						offset += 8;
						if (big > BigInt(MAX_MESSAGE)) {
							onClose();
							return;
						}
						len = Number(big);
					}
					if (len > MAX_MESSAGE) {
						onClose();
						return;
					}
					var maskKey = null;
					if (masked) {
						if (buf.length < offset + 4) {
							return;
						}
						maskKey = buf.slice(offset, offset + 4);
						offset += 4;
					}
					if (buf.length < offset + len) {
						return;
					}
					var payload = buf.slice(offset, offset + len);
					buf = buf.slice(offset + len);
					if (maskKey) {
						for (var i = 0; i < payload.length; i++) {
							payload[i] = payload[i] ^ maskKey[i % 4];
						}
					}
					if (opcode === 0x8) {
						onClose();
						return;
					}
					if (opcode === 0x9) {
						sendPong(payload);
						continue;
					}
					if (opcode === 0xA) {
						continue;
					}
					// 0x1 text, 0x0 continuation
					fragments.push(payload);
					if (fin) {
						var full = Buffer.concat(fragments);
						fragments = [];
						onMessage(full.toString('utf8'));
					}
				}
			};
		}

		// JSON-safe summarizer: depth-capped, circular-safe, functions become
		// name tags. mnemonica instances are summarized by their own
		// enumerable props — never serialized whole.
		function summarize (value, depth, seen) {
			seen = seen || [];
			if (value === null) {
				return null;
			}
			var t = typeof value;
			if (t === 'undefined') {
				return { __type: 'undefined' };
			}
			if (t === 'function') {
				return { __type: 'function', name: value.name || null };
			}
			if (t !== 'object') {
				return value;
			}
			if (seen.indexOf(value) >= 0) {
				return { __type: 'circular' };
			}
			if (depth >= 3) {
				return { __type: 'object', note: 'depth cap reached' };
			}
			seen.push(value);
			var out;
			if (Array.isArray(value)) {
				out = value.map(function (item) {
					return summarize(item, depth + 1, seen);
				});
			} else {
				out = {};
				var keys = Object.keys(value);
				for (var i = 0; i < keys.length; i++) {
					var k = keys[i];
					try {
						out[k] = summarize(value[k], depth + 1, seen);
					} catch (readErr) {
						out[k] = { __type: 'unreadable', error: String(readErr && readErr.message || readErr) };
					}
				}
			}
			seen.pop();
			return out;
		}

		// Instance summary for `instantiate`: own props of the LEAF alone miss
		// everything the parent chain constructed (mnemonica identity IS the
		// prototype chain). Walk up via utils.parent, merging own props
		// leaf-first, and record the constructor chain alongside.
		function summarizeInstance (inst) {
			var utils = mnemonica.utils || {};
			var props = {};
			var chain = [];
			var current = inst;
			var guard = 0;
			while (current && typeof current === 'object' && guard < 32) {
				guard++;
				try {
					var ctorName = current.constructor && current.constructor.name;
					chain.unshift(ctorName || '?');
				} catch (nameErr) {}
				var keys = Object.keys(current);
				for (var i = 0; i < keys.length; i++) {
					var k = keys[i];
					if (!(k in props)) {
						try {
							props[k] = summarize(current[k], 1);
						} catch (readErr) {
							props[k] = { __type: 'unreadable', error: String(readErr && readErr.message || readErr) };
						}
					}
				}
				var next = null;
				try {
					next = typeof utils.parent === 'function' ? utils.parent(current) : null;
				} catch (parentErr) {}
				if (!next || next === current) {
					break;
				}
				current = next;
			}
			return { chain: chain, props: props };
		}

		function compileHandler (body) {
			// body is the SOURCE of a function expression: classic, async,
			// or arrow. Compiled fresh each define/swap.
			var factory = new Function('return (' + body + '\n);');
			return factory();
		}

		function rootTypeNames () {
			try {
				var names = [];
				mnemonica.defaultCollection.forEach(function (Ctor, name) {
					names.push(name);
				});
				return names;
			} catch (e) {
				return [];
			}
		}

		function mnemonicaVersion () {
			try {
				var pkg = targetRequire('mnemonica/package.json');
				return pkg.version || null;
			} catch (e) {
				return null;
			}
		}

		function opDefine (params) {
			var name = params.name;
			var body = params.body;
			if (!name || typeof name !== 'string') {
				throw new Error('define: "name" (string) is required');
			}
			if (!body || typeof body !== 'string') {
				throw new Error('define: "body" (function source string) is required');
			}
			var parentPath = params.parentPath || null;
			var fullPath = parentPath ? parentPath + '.' + name : name;
			if (registry.has(fullPath)) {
				throw new Error('define: "' + fullPath + '" already defined in this session — use swap to change its handler');
			}

			var impl = compileHandler(body);
			// Born shimmed: mnemonica keeps THIS stable shell forever; swap
			// reassigns `impl` behind it. No core change — the shim lives in
			// this session's closure (Viktor's design).
			var shim = function () {
				return impl.apply(this, arguments);
			};

			var Ctor;
			if (parentPath) {
				var parent = mnemonica.lookup(parentPath);
				if (!parent) {
					throw new Error('define: parent type not found: "' + parentPath + '"');
				}
				Ctor = parent.define(name, shim, params.config || undefined);
			} else {
				Ctor = mnemonica.define(name, shim, params.config || undefined);
			}

			registry.set(fullPath, {
				path: fullPath,
				definedAt: Date.now(),
				swaps: 0,
				setImpl: function (newBody) {
					impl = compileHandler(newBody);
				},
			});

			return { path: fullPath, shimmed: true, constructor: typeof Ctor };
		}

		function opSwap (params) {
			var path = params.path;
			var body = params.body;
			if (!path) {
				throw new Error('swap: "path" is required');
			}
			if (!body || typeof body !== 'string') {
				throw new Error('swap: "body" (function source string) is required');
			}
			var entry = registry.get(path);
			if (!entry) {
				throw new Error(
					'swap: "' + path + '" is not swappable — only types born via ws define in this session can be swapped'
				);
			}
			entry.setImpl(body);
			entry.swaps += 1;
			entry.lastSwapAt = Date.now();
			return { path: path, swaps: entry.swaps };
		}

		// --- Live patch (option B-by-path) --------------------------------
		// Raw descriptor, bypassing the TypeProxy: subtypes[SymbolParentType]
		// on the subtypes Map is the TypeDescriptor itself (probe D: going
		// through the proxy lands on the shared InstanceCreator).
		function rawDescriptorByPath (path) {
			var Ctor = mnemonica.lookup(path);
			if (!Ctor) {
				throw new Error('patch: type not found: "' + path + '"');
			}
			var subtypes = Ctor.subtypes;
			var desc = subtypes && subtypes[mnemonica.SymbolParentType];
			if (!desc) {
				throw new Error('patch: no raw descriptor for "' + path + '" — is it a mnemonica type?');
			}
			return desc;
		}

		// Compile through a THROWAWAY collection: core's own define pipeline
		// wraps the handler exactly as it does for any real type (class vs
		// function, CreationHandler wiring); the compiled factory is lifted
		// off the throwaway type's RAW descriptor (subtypes[SymbolParentType]
		// — the same probe-D-safe route used for the target types). No build
		// internals, no exports-map bypass: only the public mnemonica surface.
		// The throwaway type is named after the REAL descriptor's TypeName:
		// the name is baked into the compiled factory (SymbolConstructorName
		// stamp + constructor name), and post-build validation checks the
		// instance against the descriptor's TypeName. The throwaway
		// collection is isolated, so the shared name collides with nothing.
		function compileFactoryInTarget (typeName, asClass, handler) {
			var candidate = handler;
			if (asClass) {
				var fn = handler;
				candidate = class extends fn {};
			}
			var tmp = mnemonica.createTypesCollection();
			var tmpType = tmp.define(typeName, candidate);
			var tmpDesc = tmpType.subtypes[mnemonica.SymbolParentType];
			return tmpDesc.constructHandler;
		}

		function opPatch (params) {
			var path = params.path;
			var body = params.body;
			if (!path || typeof path !== 'string') {
				throw new Error('patch: "path" is required');
			}
			if (!body || typeof body !== 'string') {
				throw new Error('patch: "body" (function source string) is required');
			}
			var desc = rawDescriptorByPath(path);
			var record = patchedRegistry.get(path);
			if (!record) {
				// bottom of the stack: the original factory. Its source is
				// not recoverable at runtime (the runtime keeps only the
				// compiled wrapper) — recorded as null.
				record = {
					original    : { factory: desc.constructHandler, source: null },
					stack       : [],
					patches     : 0,
					lastPatchAt : null
				};
				patchedRegistry.set(path, record);
			}
			// Automatic, UNIQUE DevTools name per patch version, so each
			// patch is listed and searched separately (human-watched session
			// finding: anonymous new Function scripts are hidden, and two
			// patches with the same name confuse DevTools — V8 keeps old
			// patch scripts in memory). A caller-provided sourceURL is
			// stripped first so the automatic one always wins.
			var patchNo = record.patches + 1;
			var sourceURL = 'strategy-patch/' + path + '@' + patchNo + '.js';
			var stripped = body.replace(/\/\/#[ \t]*sourceURL=[^\n]*/g, '');
			var annotated = stripped + '\n//# sourceURL=' + sourceURL;
			var handler = compileHandler(annotated);
			var factory = compileFactoryInTarget(
				desc.TypeName,
				!!(desc.config && desc.config.asClass),
				handler
			);
			record.stack.push({ factory: factory, source: annotated });
			desc.constructHandler = factory;
			record.patches += 1;
			record.lastPatchAt = Date.now();
			return {
				path      : path,
				patches   : record.patches,
				depth     : record.stack.length,
				sourceURL : sourceURL
			};
		}

		function opRollback (params) {
			params = params || {};
			if (params.all && !params.path) {
				var rolledBack = [];
				patchedRegistry.forEach(function (record, path) {
					var desc = rawDescriptorByPath(path);
					desc.constructHandler = record.original.factory;
					rolledBack.push(path);
				});
				patchedRegistry.clear();
				return { rolledBack: rolledBack };
			}
			var path = params.path;
			if (!path) {
				throw new Error('rollback: "path" or { all: true } is required');
			}
			var record = patchedRegistry.get(path);
			if (!record || record.stack.length === 0) {
				throw new Error('rollback: "' + path + '" has no patches — nothing to roll back');
			}
			var desc = rawDescriptorByPath(path);
			if (params.all) {
				// rollback { path, all: true } — straight to the original
				record.stack.length = 0;
				desc.constructHandler = record.original.factory;
				patchedRegistry.delete(path);
				return { rolledBack: [path] };
			}
			// pop ONE step: the previous stack top, or the original when the
			// stack empties
			record.stack.pop();
			if (record.stack.length === 0) {
				desc.constructHandler = record.original.factory;
				patchedRegistry.delete(path);
			} else {
				desc.constructHandler = record.stack[record.stack.length - 1].factory;
			}
			return { rolledBack: [path], depth: record.stack.length };
		}

		function opPatched () {
			var entries = [];
			patchedRegistry.forEach(function (record, path) {
				entries.push({
					path        : path,
					patches     : record.patches,
					depth       : record.stack.length,
					sources     : record.stack.map(function (step) { return step.source; }),
					lastPatchAt : record.lastPatchAt
				});
			});
			return { patched: entries };
		}

		// --- Module reload (Mode 2) ----------------------------------------
		// {module, code}: the agent compiles ONE module locally with the
		// app's tsconfig (inlineSourceMap+inlineSources) and sends the JS.
		// The secondary compiles it under its real filename — ?v=N so
		// DevTools lists each reload separately (the embedded map still
		// resolves to the TS) — evaluates it with define/registerHook
		// intercepted, then replaces the OLD module.exports IN PLACE.
		// In-flight requests finish on old code; the next request runs new.
		// Probe (2026-10-01-module-reload): this reaches every call style
		// except true destructured require-bindings (option (b), liveEdit,
		// covers those — and V8 refuses it while a request is suspended in
		// the old function: BlockedByActiveGenerator, returned verbatim).
		var ModuleCtor = targetRequire('module');
		var pathUtil = targetRequire('path');
		var reloadCounts = new Map();
		// reload-to-dev D review F1: which hooks each module path registered
		// (snapshot-diffed per reload — see opReload)
		var hookJournal = new Map();

		function swapHandlerOnExistingPath (fullPath, handler) {
			var desc = rawDescriptorByPath(fullPath);
			var factory = compileFactoryInTarget(
				desc.TypeName,
				!!(desc.config && desc.config.asClass),
				handler
			);
			desc.constructHandler = factory;
			return desc;
		}

		async function opReload (params) {
			var modulePath = params.module;
			var code = params.code;
			if (!modulePath || typeof modulePath !== 'string') {
				throw new Error('reload: "module" (the built file\'s path in the running app) is required');
			}
			if (!code || typeof code !== 'string') {
				throw new Error('reload: "code" (the compiled JS, map embedded) is required');
			}
			var resolved = pathUtil.resolve(modulePath);
			var oldModule = ModuleCtor._cache[resolved];
			if (!oldModule) {
				throw new Error('reload: "' + resolved + '" is not loaded in this process — only loaded modules can be reloaded');
			}
			if (oldModule.parent === null) {
				throw new Error('reload: "' + resolved + '" is the ENTRY module — reloading it is a full restart; refused');
			}
			var version = (reloadCounts.get(resolved) || 0) + 1;
			var scriptName = resolved + '?v=' + version;

			// intercept define during the re-evaluation: existing path →
			// STAGE a handler swap (applied only after the whole module
			// evaluates — a module that throws must not leave half-swapped
			// types behind); the SAME type object is returned so the
			// module's own references stay connected. New path → normal
			// define; a type REMOVED from the file stays declared.
			var ownedTypes = new Map(); // path → TypeCtor
			var stagedSwaps = [];       // {path, handler}
			var hookSnapshots = new Map(); // TypeCtor → Map(hookType → Set copy)
			var origDefine = mnemonica.define;

			function snapshotHooks (ctor) {
				if (hookSnapshots.has(ctor)) { return; }
				var snap = new Map();
				if (ctor.hooks) {
					Object.keys(ctor.hooks).forEach(function (ht) {
						snap.set(ht, new Set(ctor.hooks[ht]));
					});
				}
				hookSnapshots.set(ctor, snap);
			}

			function interceptedDefine () {
				var args = Array.prototype.slice.call(arguments);
				if (typeof args[0] !== 'string') {
					// define(SomeFunction | SomeClass) — the type is named by
					// the function or class itself; no swap is staged for it,
					// let core handle it
					return origDefine.apply(mnemonica, args);
				}
				var name = args[0];
				var handler = args.filter(function (a, i) { return i > 0 && typeof a === 'function'; })[0];
				var existing = mnemonica.lookup(name);
				if (existing) {
					if (typeof handler !== 'function') {
						throw new Error('reload: define("' + name + '") carries no construct handler — cannot swap');
					}
					stagedSwaps.push({ path: name, handler: handler });
					ownedTypes.set(name, existing);
					snapshotHooks(existing);
					return existing;
				}
				var created = origDefine.apply(mnemonica, args);
				ownedTypes.set(name, created);
				snapshotHooks(created);
				return created;
			}
			// NOTE: nested `.define()` chains on an owned type are NOT
			// intercepted — wrapping the method would write through the
			// TypeProxy onto core's SHARED InstanceCreator (probe D's trap).
			// A module that re-declares EXISTING nested subtypes at top level
			// will hear ALREADY_DECLARED (readable); patch those paths instead.
			// Nested NEW subtypes define normally during the re-evaluation.

			// HOOKS (replace, never duplicate): instead of intercepting
			// registerHook (which misses the type-method form and cannot be
			// attributed), the owned types' hook Sets are SNAPSHOT-DIFFED:
			// entries the journaled module registered before are removed
			// exactly, entries added during this evaluation become the new
			// journal. Other modules' hooks on the same type survive; two
			// same-type hooks both stay. This covers the free export form
			// AND Type.registerHook — both write the same Sets.
			function removeStagedHookAdditions () {
				hookSnapshots.forEach(function (snap, ctor) {
					var now = ctor.hooks || {};
					Object.keys(now).forEach(function (ht) {
						var before = snap.get(ht) || new Set();
						now[ht].forEach(function (cb) {
							if (!before.has(cb)) { now[ht].delete(cb); }
						});
					});
				});
			}

			var fresh = new ModuleCtor(scriptName, oldModule.parent);
			fresh.filename = scriptName;
			fresh.paths = ModuleCtor._nodeModulePaths(pathUtil.dirname(resolved));
			mnemonica.define = interceptedDefine;
			var freshExports;
			try {
				fresh._compile(code, scriptName);
				freshExports = fresh.exports;
				reloadCounts.set(resolved, version);
			} catch (compileErr) {
				// atomicity: undo the hook additions this evaluation made —
				// handler swaps were only staged, nothing else changed
				removeStagedHookAdditions();
				throw new Error('reload: evaluation of ' + scriptName + ' failed: ' + (compileErr && compileErr.message));
			} finally {
				mnemonica.define = origDefine;
			}
			// success — commit: apply the staged handler swaps, then re-journal
			// the hooks (remove exactly what the previous version registered,
			// keep what this evaluation added)
			stagedSwaps.forEach(function (swap) {
				swapHandlerOnExistingPath(swap.path, swap.handler);
			});
			// FIRST reload of this module: the original load's hooks were
			// never journaled (nothing was watching when it registered).
			// Attribute them by source: a snapshot callback whose source text
			// appears in the module's ORIGINAL script source (read via the
			// debugger) belongs to this module; hooks other modules placed on
			// the same type do not match and survive. From the second reload
			// on, the journal itself is authoritative.
			var prevHooks = hookJournal.get(resolved);
			var hookSeeded = true;
			if (prevHooks === undefined) {
				var origSource = await fetchOriginalSource(resolved);
				prevHooks = [];
				if (origSource !== null) {
					hookSnapshots.forEach(function (snap, ctor) {
						snap.forEach(function (beforeSet, ht) {
							beforeSet.forEach(function (cb) {
								var src = '';
								try { src = Function.prototype.toString.call(cb); } catch (e) {}
								if (src && origSource.indexOf(src) !== -1) {
									prevHooks.push({ ctor: ctor, hookType: ht, cb: cb });
								}
							});
						});
					});
				} else {
					hookSeeded = false;
				}
			}
			prevHooks.forEach(function (e) {
				if (e.ctor.hooks && e.ctor.hooks[e.hookType]) {
					e.ctor.hooks[e.hookType].delete(e.cb);
				}
			});
			var stagedHooks = [];
			hookSnapshots.forEach(function (snap, ctor) {
				var now = ctor.hooks || {};
				Object.keys(now).forEach(function (ht) {
					var before = snap.get(ht) || new Set();
					now[ht].forEach(function (cb) {
						if (!before.has(cb)) {
							stagedHooks.push({ ctor: ctor, hookType: ht, cb: cb });
						}
					});
				});
			});
			hookJournal.set(resolved, stagedHooks);
			// (a): replace exports IN PLACE on the old module.exports object
			var oldExports = oldModule.exports;
			if (oldExports && typeof oldExports === 'object') {
				for (var key of Object.keys(freshExports)) {
					oldExports[key] = freshExports[key];
				}
			} else {
				oldModule.exports = freshExports;
			}
			return {
				module     : resolved,
				version    : version,
				scriptName : scriptName,
				swapped    : Array.from(ownedTypes.keys()),
				hookSeeded : hookSeeded,
			};
		}

		// Original script source for first-reload hook attribution (F1):
		// read via a short-lived inspector session, cached per module. null
		// when the debugger cannot surface the script (hooks then keep the
		// conservative behavior: originals linger, never foreign removals).
		var origSourceCache = new Map();
		async function fetchOriginalSource (resolved) {
			if (origSourceCache.has(resolved)) {
				return origSourceCache.get(resolved);
			}
			var result = null;
			var inspectorModule;
			try {
				inspectorModule = targetRequire('node:inspector');
			} catch (e) {
				origSourceCache.set(resolved, null);
				return null;
			}
			var session = new inspectorModule.Session();
			var found = null;
			session.on('Debugger.scriptParsed', function (event) {
				if (!found && event.params.url === 'file://' + resolved) {
					found = event.params;
				}
			});
			session.connect();
			try {
				await new Promise(function (resolve, reject) {
					session.post('Debugger.enable', function (err) {
						if (err) { reject(new Error(String(err))); } else { resolve(); }
					});
				});
				await new Promise(function (resolve, reject) {
					session.post('Debugger.setSkipAllPauses', { skip: true }, function (err) {
						if (err) { reject(new Error(String(err))); } else { resolve(); }
					});
				});
				if (found) {
					var srcResult = await new Promise(function (resolve) {
						session.post('Debugger.getScriptSource', { scriptId: found.scriptId }, function (err, res) {
							resolve(err ? null : res);
						});
					});
					if (srcResult && typeof srcResult.scriptSource === 'string') {
						result = srcResult.scriptSource;
					}
				}
			} catch (e) {
				result = null;
			} finally {
				try {
					session.post('Debugger.setSkipAllPauses', { skip: false }, function () {
						session.post('Debugger.disable', function () {
							session.disconnect();
						});
					});
				} catch (e) {
					try { session.disconnect(); } catch (e2) {}
				}
			}
			origSourceCache.set(resolved, result);
			return result;
		}

		// --- Live edit (option b, explicit) ---------------------------------
		// {module, code}: Debugger.setScriptSource on the running script —
		// reaches even true destructured require-bindings, but V8 refuses
		// while a request is suspended in the old function
		// (BlockedByActiveGenerator — returned verbatim, per the probe).
		// The inspector session is opened per call and never pauses.
		async function opLiveEdit (params) {
			var modulePath = params.module;
			var code = params.code;
			if (!modulePath || typeof modulePath !== 'string') {
				throw new Error('liveEdit: "module" is required');
			}
			if (!code || typeof code !== 'string') {
				throw new Error('liveEdit: "code" is required');
			}
			var resolved = pathUtil.resolve(modulePath);
			var inspectorModule;
			try {
				inspectorModule = targetRequire('node:inspector');
			} catch (e) {
				throw new Error('liveEdit: node:inspector is not available in this runtime');
			}
			var session = new inspectorModule.Session();
			var parsedScripts = [];
			session.on('Debugger.scriptParsed', function (event) {
				parsedScripts.push(event.params);
			});
			session.connect();
			try {
				await new Promise(function (resolve, reject) {
					session.post('Debugger.enable', function (err) {
						if (err) { reject(new Error(String(err))); } else { resolve(); }
					});
				});
				// F3: while our session has the debugger enabled, a
				// 'debugger;' statement or a pause-on-exception would pause
				// the thread and NOTHING in-process could resume it — a
				// permanent hang. Skip all pauses for OUR session only (does
				// not affect a human's own debugger session) for the duration
				// of the edit, then restore.
				await new Promise(function (resolve, reject) {
					session.post('Debugger.setSkipAllPauses', { skip: true }, function (err) {
						if (err) { reject(new Error(String(err))); } else { resolve(); }
					});
				});
				// target the LIVE code: after reloads the module's current
				// functions may live on a ?v=N script — take the highest
				// version. NOTE: the inspector percent-encodes the '?v=' in
				// the script name (%3Fv=1) — match both forms.
				var prefix = 'file://' + resolved;
				var best = null;
				var bestV = -1;
				parsedScripts.forEach(function (s) {
					var idx = s.url.indexOf('?v=');
					var enc = s.url.indexOf('%3Fv=');
					var at = idx >= 0 ? idx : enc;
					if (at < 0) { return; }
					if (s.url.slice(0, at) !== prefix) { return; }
					var v = parseInt(s.url.slice(at + (idx >= 0 ? 3 : 5)), 10);
					if (!isNaN(v) && v > bestV) {
						bestV = v;
						best = s;
					}
				});
				if (!best) {
					best = parsedScripts.find(function (s) {
						return s.url === prefix || s.url.endsWith('/' + pathUtil.basename(resolved));
					});
				}
				if (!best) {
					throw new Error('liveEdit: no parsed script for "' + resolved + '" — is the module loaded?');
				}
				var target = best;
				var editResult = await new Promise(function (resolve) {
					session.post('Debugger.setScriptSource', {
						scriptId     : target.scriptId,
						scriptSource : code,
					}, function (err, result) {
						// V8's own outcome, verbatim — incl. refusals like
						// BlockedByActiveGenerator when a request is
						// suspended inside the old function
						resolve(err ? { error: String(err) } : result);
					});
				});
				return {
					module    : resolved,
					scriptUrl : target.url,
					edit      : editResult,
				};
			} finally {
				try {
					session.post('Debugger.setSkipAllPauses', { skip: false }, function () {
						session.post('Debugger.disable', function () {
							session.disconnect();
						});
					});
				} catch (e) {
					try { session.disconnect(); } catch (e2) {}
				}
			}
		}

		async function opInstantiate (params) {
			var path = params.path;
			if (!path) {
				throw new Error('instantiate: "path" is required');
			}
			// Mnemonica semantics: subtypes are constructed from parent
			// INSTANCES (new parentInstance.SubType(...)), never from a bare
			// looked-up constructor — that trips "wrong modification pattern".
			// So a nested path walks the chain: each level is constructed from
			// the previous level's instance. Intermediate levels take their
			// args from chainArgs[prefixPath] (default []); the leaf takes args.
			var segments = path.split('.');
			var leafArgs = params.args || [];
			var chainArgs = params.chainArgs || {};

			var current = null;
			var currentPath = '';
			for (var i = 0; i < segments.length; i++) {
				currentPath = currentPath ? currentPath + '.' + segments[i] : segments[i];
				var isLeaf = i === segments.length - 1;
				var levelArgs = isLeaf ? leafArgs : (chainArgs[currentPath] || []);
				var Ctor;
				if (current === null) {
					Ctor = mnemonica.lookup(currentPath);
					if (!Ctor) {
						throw new Error('instantiate: type not found: "' + currentPath + '"');
					}
				} else {
					Ctor = current[segments[i]];
					if (typeof Ctor !== 'function') {
						throw new Error('instantiate: "' + currentPath + '" is not a subtype of the parent instance');
					}
				}
				// Async constructors yield thenable instances; awaiting a
				// plain instance is a pass-through.
				current = await new Ctor(...levelArgs);
			}
			return { path: path, instance: summarizeInstance(current) };
		}

		async function opEval (params) {
			var expression = params.expression;
			if (!expression || typeof expression !== 'string') {
				throw new Error('eval: "expression" (string) is required');
			}
			// Expression-only by design (v1): it is wrapped and awaited.
			// `mnemonica` and `registry` are in scope for the expression.
			var fn = new Function(
				'mnemonica',
				'registry',
				'return (async () => (' + expression + '\n))();'
			);
			var value = await fn(mnemonica, registry);
			return { value: summarize(value, 0) };
		}

		function opList () {
			var entries = [];
			registry.forEach(function (entry, path) {
				entries.push({
					path: path,
					definedAt: entry.definedAt,
					swaps: entry.swaps,
					lastSwapAt: entry.lastSwapAt || null,
				});
			});
			return {
				protocol: 1,
				pid: process.pid,
				shimmed: entries,
				rootTypes: rootTypeNames(),
			};
		}

		// --- Trace push subscription (B2) -----------------------------------
		// dive PUBLISHES edge lifecycle events; this bridges them onto the WS
		// channel as unsolicited notifications, so trace acquisition no longer
		// polls over CDP. Construction edges ride the opt-in 'create' event
		// (@mnemonica/dive >= 0.8.0); on older dive the channel still pushes
		// invocation edges via 'enter' and reports create as unsupported.
		// 'leave'/'settle' re-publish the SAME edge id with its completion
		// (status + duration) — subscribers must upsert by id, not append.
		var traceSubscribers = new Set();
		var traceBuffer = [];
		var TRACE_BUFFER_CAP = 5000;
		var traceFlushTimer = null;
		var traceHookDetach = [];
		var traceEventsActive = [];
		var diveTried = false;
		var diveModule = null;

		function loadDive () {
			if (!diveTried) {
				diveTried = true;
				try {
					diveModule = targetRequire('@mnemonica/dive');
				} catch (e) {
					diveModule = null;
				}
			}
			return diveModule;
		}

		var propsReaderTried = false;
		var propsReader = null;

		// Same instanceType resolution as cdp-scripts/dive-trace.js: the
		// edge's live instance cannot cross the wire, its mnemonica TypeName
		// is what the panel matches bulbs by.
		function instanceTypeOf (instance) {
			if (!propsReaderTried) {
				propsReaderTried = true;
				try {
					var mnemonicaModule = targetRequire('mnemonica/module');
					propsReader = mnemonicaModule.getProps || null;
				} catch (e) {
					propsReader = null;
				}
			}
			if (!instance || !propsReader) {
				return null;
			}
			try {
				var props = propsReader(instance);
				var type = props && props.__type__;
				return (type && type.TypeName) || null;
			} catch (e) {
				return null;
			}
		}

		function mapTraceEdge (edge) {
			// Wanted #2: the adapter publishes edgeId → OTEL traceId on a
			// global map (it owns the spans; we cannot see them here), so
			// mnemographica's Live Trace can offer the "Open in Jaeger" jump
			var traceIds = globalThis.__mnemonicaDiveTraceIds;
			var traceId = (traceIds && typeof traceIds.get === 'function')
				? (traceIds.get(edge.id) || null)
				: null;
			return {
				id: edge.id,
				parentId: edge.parentId,
				name: edge.name,
				kind: edge.kind,
				status: edge.status,
				duration: (edge.duration === undefined) ? null : edge.duration,
				ts: edge.ts,
				instanceType: instanceTypeOf(edge.instance),
				// dive >= 0.8.3: explicit vs ambient attribution — the
				// panel distrusts ambient bulbs; null on older dive
				instanceSource: edge.instanceSource || null,
				traceId: traceId,
			};
		}

		function flushTrace () {
			if (traceBuffer.length === 0) {
				return;
			}
			var batch = traceBuffer;
			traceBuffer = [];
			var notification = { op: 'trace', params: { edges: batch } };
			traceSubscribers.forEach(function (send) {
				send(notification);
			});
		}

		function stopTraceHooks () {
			if (traceFlushTimer) {
				clearInterval(traceFlushTimer);
				traceFlushTimer = null;
			}
			traceHookDetach.forEach(function (detach) {
				try {
					detach();
				} catch (e) {}
			});
			traceHookDetach = [];
			traceEventsActive = [];
			traceBuffer = [];
		}

		// A closed socket silently unsubscribes; the last one out tears the
		// hooks down so an unsubscribed channel costs the target nothing.
		function dropTraceSubscriber (send) {
			traceSubscribers.delete(send);
			if (traceSubscribers.size === 0) {
				stopTraceHooks();
			}
		}

		function opTraceSubscribe (params, send) {
			var dive = loadDive();
			if (!dive || typeof dive.registerHook !== 'function') {
				throw new Error('traceSubscribe: target runtime has no @mnemonica/dive registerHook — needs @mnemonica/dive >= 0.5.0');
			}
			if (traceSubscribers.has(send)) {
				return { subscribed: true, already: true, events: traceEventsActive.slice() };
			}

			var wanted = (params && Array.isArray(params.events) && params.events.length > 0)
				? params.events
				// enter/create alone leave every call edge 'running' forever —
				// leave/settle carry the completion (status + duration) and
				// surface errors, so they are in the default set
				: ['enter', 'create', 'leave', 'settle'];
			var unsupported = [];

			if (traceHookDetach.length === 0) {
				// First subscriber: attach the dive hooks. 'create' is probed —
				// a dive without it throws on registration, which we contain and
				// report instead of failing the subscription.
				wanted.forEach(function (event) {
					try {
						var detach = dive.registerHook(event, function (payload) {
							if (!payload || !payload.edge) {
								return;
							}
							if (traceBuffer.length >= TRACE_BUFFER_CAP) {
								traceBuffer.shift();
							}
							traceBuffer.push(mapTraceEdge(payload.edge));
						});
						traceHookDetach.push(detach);
						traceEventsActive.push(event);
					} catch (e) {
						unsupported.push(event);
					}
				});
				if (traceHookDetach.length === 0) {
					throw new Error('traceSubscribe: no requested events supported by the target dive (wanted: ' + wanted.join(', ') + ')');
				}
				var flushMs = (params && typeof params.flushMs === 'number' && params.flushMs >= 20)
					? params.flushMs
					: 150;
				traceFlushTimer = setInterval(flushTrace, flushMs);
			}

			traceSubscribers.add(send);
			var result = {
				subscribed: true,
				events: traceEventsActive.slice(),
			};
			if (unsupported.length > 0) {
				result.unsupported = unsupported;
			}
			return result;
		}

		function opTraceUnsubscribe (send) {
			dropTraceSubscriber(send);
			return { subscribed: false };
		}

		// Role gates (target architecture: main OBSERVES, the secondary is
		// CHANGED). observer — traces only: every write op refused readably.
		// debug — hot-swap tools only: trace ops refused. No role = full.
		var WRITE_OPS = ['define', 'swap', 'patch', 'rollback', 'instantiate', 'eval', 'reload', 'liveEdit'];
		var TRACE_OPS = ['traceSubscribe', 'traceUnsubscribe'];

		async function dispatch (msg, send) {
			var params = msg.params || {};
			if (role === 'observer' && WRITE_OPS.indexOf(msg.op) !== -1) {
				throw new Error('"' + msg.op + '" is refused on this channel: role "observer" is traces-only (no write ops)');
			}
			if (role === 'debug' && TRACE_OPS.indexOf(msg.op) !== -1) {
				throw new Error('"' + msg.op + '" is refused on this channel: role "debug" is hot-swap tools only (no trace ops)');
			}
			switch (msg.op) {
			case 'ping':
				return { pong: true, timestamp: Date.now() };
			case 'define':
				return opDefine(params);
			case 'swap':
				return opSwap(params);
			case 'patch':
				return opPatch(params);
			case 'rollback':
				return opRollback(params);
			case 'patched':
				return opPatched();
			case 'reload':
				return await opReload(params);
			case 'liveEdit':
				return await opLiveEdit(params);
			case 'instantiate':
				return await opInstantiate(params);
			case 'eval':
				return await opEval(params);
			case 'list':
				return opList();
			case 'traceSubscribe':
				return opTraceSubscribe(params, send);
			case 'traceUnsubscribe':
				return opTraceUnsubscribe(send);
			default:
				throw new Error('unknown op: "' + msg.op + '"');
			}
		}

		function handleConnection (socket) {
			function send (obj) {
				try {
					socket.write(encodeText(JSON.stringify(obj)));
				} catch (writeErr) {}
			}

			send({
				op: 'welcome',
				protocol: 1,
				pid: process.pid,
				mnemonica: mnemonicaVersion(),
				rootTypes: rootTypeNames(),
				role: role,
				path: mountServer ? mountPath : null,
			});

			var onData = makeFrameParser(
				function (text) {
					var msg;
					try {
						msg = JSON.parse(text);
					} catch (parseErr) {
						send({ id: null, ok: false, error: { message: 'bad JSON message' } });
						return;
					}
					dispatch(msg, send).then(function (result) {
						send({ id: msg.id, ok: true, result: result });
					}, function (err) {
						send({
							id: msg.id,
							ok: false,
							error: {
								message: String(err && err.message || err),
								stack: err && err.stack ? String(err.stack) : null,
							},
						});
					});
				},
				function () {
					try {
						socket.end();
					} catch (e) {}
				},
				function (payload) {
					try {
						socket.write(encodeFrame(0xA, payload));
					} catch (e) {}
				}
			);

			socket.on('data', onData);
			// Client errors must never take the target down
			socket.on('error', function () {});
			socket.on('close', function () {
				dropTraceSubscriber(send);
			});
		}

		function upgradeHandler (req, socket) {
			try {
				var url = new URL(req.url, 'http://localhost');
				// Mounted mode shares the app http.Server with other upgrade
				// consumers (e.g. infer-debug's inspector tunnel): only our own
				// path is claimed here — anything else is left for them.
				if (mountServer && url.pathname !== mountPath) {
					return;
				}
				var key = req.headers['sec-websocket-key'];
				if (url.searchParams.get('token') !== token || !key) {
					socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
					socket.destroy();
					return;
				}
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\n' +
					'Upgrade: websocket\r\n' +
					'Connection: Upgrade\r\n' +
					'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
				);
				handleConnection(socket);
			} catch (e) {
				try {
					socket.destroy();
				} catch (destroyErr) {}
			}
		}

		var server;
		if (mountServer) {
			// Mounted mode: no own listener — the channel rides the app's
			// http.Server as an upgrade path (target architecture: one pod,
			// one port). The app stays the owner of the server, always.
			if (selfAttach) {
				mountServer.on('upgrade', upgradeHandler);
			}
			server = mountServer;
		} else {
			if (!selfAttach) {
				throw new Error(
					'attach:false needs an existing server — pass { server } and hand upgradeHandler to your own upgrade decision point'
				);
			}
			server = http.createServer();
			server.on('upgrade', upgradeHandler);
			await new Promise(function (resolve, reject) {
				server.once('error', reject);
				// Self-hosted path (startStrategyClient) may pin the port via a
				// global; CDP injection never sets it and stays ephemeral.
				server.listen(opts.port || 0, '127.0.0.1', resolve);
			});
		}
		var address = typeof server.address === 'function' ? server.address() : null;
		var port = address && typeof address === 'object' ? address.port : null;

		global.__strategyWS = {
			listening: true,
			server: server,
			mounted: !!mountServer,
			role: role,
			token: token,
			port: port,
			registry: registry,
			startedAt: Date.now(),
			// With attach:false the app owns the upgrade routing: hand this
			// to its decision point (infer-debug's appUpgradeHandler).
			upgradeHandler: upgradeHandler,
			// Teardown that NEVER kills the host: mounted mode only detaches
			// the upgrade listener; standalone closes its own server.
			stop: function () {
				Array.from(traceSubscribers).forEach(function (send) {
					dropTraceSubscriber(send);
				});
				if (traceFlushTimer) {
					clearInterval(traceFlushTimer);
					traceFlushTimer = null;
				}
				if (selfAttach) {
					server.removeListener('upgrade', upgradeHandler);
				}
				if (!mountServer && typeof server.close === 'function') {
					try { server.close(); } catch (closeErr) {}
				}
			},
		};

		return {
			success: true,
			alreadyRunning: false,
			port: port,
			token: token,
			pid: process.pid,
			protocol: 1,
			upgradeHandler: selfAttach ? undefined : upgradeHandler,
			ops: ['ping', 'define', 'swap', 'patch', 'rollback', 'patched', 'reload', 'liveEdit', 'instantiate', 'eval', 'list', 'traceSubscribe', 'traceUnsubscribe'],
		};
	} catch (e) {
		return { success: false, error: e.message, stack: e.stack };
	}
})()
