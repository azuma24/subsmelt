import { execFileSync } from "node:child_process";
import { copyFileSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../native/", import.meta.url));
const library = { darwin: "libsubsmelt.dylib", linux: "libsubsmelt.so", win32: "subsmelt.dll" }[process.platform];
if (!library) throw new Error(`Unsupported native build platform: ${process.platform}`);
execFileSync("cargo", ["build", "--release", "--locked", "--target-dir", "target"], { cwd, stdio: "inherit" });
// Don't truncate the library underneath an already-running server.
const destination = `${cwd}subsmelt.node`;
const temp = `${destination}.${process.pid}.tmp.node`;
try {
  copyFileSync(`${cwd}target/release/${library}`, temp);
  execFileSync(process.execPath, ["-e", "require(process.argv[1])", temp], { stdio: "inherit" });
  renameSync(temp, destination);
} finally {
  rmSync(temp, { force: true });
}
