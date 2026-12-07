const { execFileSync, spawnSync } = require("node:child_process");
const { join } = require("node:path");

module.exports = function verifyMacRelease(context) {
  if (context.electronPlatformName !== "darwin") return;

  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const signature = spawnSync("/usr/bin/codesign", ["--display", "--verbose=4", app], { encoding: "utf8" });
  if (signature.error) throw signature.error;
  if (signature.status !== 0 || !/^Authority=Developer ID Application:/m.test(signature.stderr)) {
    throw new Error("The macOS release requires a Developer ID Application signature.");
  }

  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  // electron-builder v26 can skip notarization when credentials are missing.
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", app], { stdio: "inherit" });
};
