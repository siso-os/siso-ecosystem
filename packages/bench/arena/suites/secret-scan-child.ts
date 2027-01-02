// SPDX-License-Identifier: MIT
// Prints the files under a folder in which Bedrock's findSecrets sees a credential, as a JSON list of paths.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { findSecrets } from '../../../contract/contract.api.ts'

const root = process.argv[2] ?? '.'
const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
process.stdout.write(JSON.stringify(files.filter((f) => findSecrets(readFileSync(f, 'utf8')).length > 0).map((f) => relative(root, f))))
