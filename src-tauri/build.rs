fn main() {
    // Windows 上 libssh2-sys 会随包编译一份静态 OpenSSL，那些 .lib 里的目标文件带着 /Zi
    // 调试信息，却拿不到配套的 ossl_static.pdb（obj 里记的是已被 openssl-src 删掉的中间
    // 目录绝对路径），于是每次链接都会刷几百行
    //   LNK4099: PDB 'ossl_static.pdb' was not found with 'libcrypto-lib-*.obj'
    //
    // 只在链接最终产物时加 /IGNORE:4099。放在 build.rs 而不是 .cargo/config.toml 的
    // rustflags：rustflags 参与每一个 crate 的指纹，改一次就全量重编（含 vendored OpenSSL
    // 的 nmake，10~30 分钟）；`rustc-link-arg` 只作用于本包的最终链接，改它只重编
    // pixiu-shell 自己。macOS / Linux 不加这个参数。
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/IGNORE:4099");
    }

    tauri_build::build()
}
