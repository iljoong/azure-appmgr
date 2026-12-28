import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const run = scenario => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
  $ErrorActionPreference = 'Stop'
  $scenario = '${scenario}'
  $tenant = '11111111-1111-4111-8111-111111111111'
  $app = '22222222-2222-4222-8222-222222222222'
  $principal = '33333333-3333-4333-8333-333333333333'
  $objectId = '44444444-4444-4444-8444-444444444444'
  $global:LASTEXITCODE = 0
  $global:records = '[]'
  function az {
    $command = $args -join ' '
    if ($command -like 'account show *') {
      if ($scenario -eq 'tenant') { return $app }
      return $tenant
    }
    if ($command -like "ad app show *--id $app *") {
      return (@{ id = $objectId; appId = $app } | ConvertTo-Json)
    }
    if ($command -like "ad app federated-credential list *--id $objectId *") {
      if ($scenario -eq 'denied') { $global:LASTEXITCODE = 1; return }
      return $global:records
    }
    if ($command -like "ad app federated-credential create *--id $objectId *") {
      $file = $args[$args.IndexOf('--parameters') + 1].Substring(1)
      $json = Get-Content -Raw -LiteralPath $file
      [Console]::WriteLine("CREATE $json")
      if ($scenario -ne 'unconfirmed') { $global:records = "[$json]" }
      return
    }
    throw 'unexpected command'
  }
  $params = @{TenantId=$tenant; AppClientId=$app; GatewayPrincipalId=$principal; Name='gateway-fic'}
  $scriptPath = './scripts/ensure-gateway-fic.ps1'
  if ($scenario -in 'name','subject','case') {
    $record = @{name='gateway-fic'; issuer="https://login.microsoftonline.com/$tenant/v2.0"; subject=$principal; audiences=@('api://AzureADTokenExchange')}
    if ($scenario -eq 'name') { $record.subject = $app }
    if ($scenario -eq 'subject') { $record.name = 'other' }
    if ($scenario -eq 'case') { $record.audiences = @('api://azureadtokenexchange') }
    $global:records = ConvertTo-Json -InputObject @($record)
  }
  & $scriptPath @params -Apply:($scenario -ne 'preview')
  if ($scenario -eq 'apply') { & $scriptPath @params -Apply }
`], { cwd: new URL('../', import.meta.url), encoding: 'utf8' })

test('FIC preview is read-only and apply creates the exact trust once', () => {
  const preview = run('preview')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /missing/)
  assert.doesNotMatch(preview.stdout, /CREATE/)
  const applied = run('apply')
  assert.equal(applied.status, 0, applied.stderr)
  assert.match(applied.stdout, /unchanged/)
  const creates = applied.stdout.split(/\r?\n/).filter(line => line.startsWith('CREATE '))
  assert.equal(creates.length, 1)
  assert.deepEqual(JSON.parse(creates[0].slice(7)), {
    name: 'gateway-fic', issuer: 'https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111/v2.0',
    subject: '33333333-3333-4333-8333-333333333333', audiences: ['api://AzureADTokenExchange'],
  })
})

test('tenant, access and trust conflicts stop before writing; creation requires readback', () => {
  for (const scenario of ['tenant', 'denied', 'name', 'subject', 'case', 'unconfirmed']) {
    const result = run(scenario)
    assert.notEqual(result.status, 0, scenario)
    if (scenario === 'unconfirmed') assert.match(result.stdout, /CREATE/)
    else assert.doesNotMatch(result.stdout, /CREATE/)
  }
})
