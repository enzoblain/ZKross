//! zkross-prover CLI: the library's commands for scripts and services. Each
//! command prints its JSON result on stdout.

use std::{fs, process::ExitCode};

use anyhow::{Context, Result, bail};
use serde_json::Value;

const USAGE: &str = "\
usage: zkross-prover <command> ...
  build-transact   <req.json>              inputs for policy_tx_2_2_gvk_T
  build-bridge-out <req.json>              inputs for bridge_out (docs/spec.md B8)
  build-bridge-in  <req.json>              inputs for bridge_in (docs/spec.md B8)
  prove <inputs.json> --pk <file> --graph <file> --r1cs <file>
                                           Groth16 proof of a build-* result
  pubkey <sk>                              SPP note public key
  commitment <amount> <pk> <blinding>      SPP note commitment
  bridge-message <req.json>                C and its claim nullifier (docs/spec.md B3, B4)
  admin-key <d_priv>                       the admin's Global View Key D
  decrypt <req.json>                       admin decryption of GVK ciphertexts
  tree-root <req.json>                     root of {levels, leaves}";

fn read_text(path: &str) -> Result<String> {
    fs::read_to_string(path).with_context(|| format!("read {path}"))
}

fn read_bytes(path: &str) -> Result<Vec<u8>> {
    fs::read(path).with_context(|| format!("read {path}"))
}

/// The value following `flag`.
fn flag_value<'a>(args: &'a [String], flag: &str) -> Result<&'a str> {
    let i = args
        .iter()
        .position(|a| a == flag)
        .with_context(|| format!("missing {flag}"))?;
    args.get(i + 1)
        .map(String::as_str)
        .with_context(|| format!("missing value for {flag}"))
}

fn run(args: &[String]) -> Result<Value> {
    let Some(command) = args.first() else {
        bail!("missing command\n\n{USAGE}");
    };
    let arg = |i: usize| -> Result<&str> {
        args.get(i)
            .map(String::as_str)
            .with_context(|| format!("{command}: missing argument {i}\n\n{USAGE}"))
    };
    match command.as_str() {
        "build-transact" => zkross_prover::build_transact(&read_text(arg(1)?)?),
        "build-bridge-out" => zkross_prover::build_bridge_out(&read_text(arg(1)?)?),
        "build-bridge-in" => zkross_prover::build_bridge_in(&read_text(arg(1)?)?),
        "prove" => zkross_prover::prove(
            &read_text(arg(1)?)?,
            &read_bytes(flag_value(args, "--pk")?)?,
            &read_bytes(flag_value(args, "--graph")?)?,
            &read_bytes(flag_value(args, "--r1cs")?)?,
        ),
        "pubkey" => zkross_prover::pubkey_of(arg(1)?),
        "commitment" => zkross_prover::commitment_of(arg(1)?, arg(2)?, arg(3)?),
        "bridge-message" => zkross_prover::bridge_message_of(&read_text(arg(1)?)?),
        "admin-key" => zkross_prover::admin_key_of(arg(1)?),
        "decrypt" => zkross_prover::decrypt(&read_text(arg(1)?)?),
        "tree-root" => zkross_prover::tree_root(&read_text(arg(1)?)?),
        other => bail!("unknown command {other}\n\n{USAGE}"),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("error: {e:#}");
            ExitCode::FAILURE
        }
    }
}
