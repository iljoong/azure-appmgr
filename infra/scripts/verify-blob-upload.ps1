#requires -Version 7.0
<#
.SYNOPSIS
운영자 전용: -Apply로 커밋된 앱 소스를 upload 컨테이너에 업로드합니다.
#>
[CmdletBinding()]
param([Parameter(Position=0,Mandatory)][string]$SourceDir, [Parameter(Position=1,Mandatory)][string]$App, [switch]$Apply)
. (Join-Path $PSScriptRoot 'verify-common.ps1')
if (!$Apply) { throw '업로드에는 -Apply가 필요합니다.' }
Assert-AppId $App
Assert-Field $env:AZURE_SUBSCRIPTION_ID $guidPattern 'AZURE_SUBSCRIPTION_ID'
Assert-Field $env:STORAGE_ACCOUNT '[a-z0-9]{3,24}' 'STORAGE_ACCOUNT'
Get-Command az, git, tar | Out-Null
$repo = Invoke-Checked git @('-C', $SourceDir, 'rev-parse', '--show-toplevel')
$commit = Invoke-Checked git @('-C', $repo, 'rev-parse', '--verify', 'HEAD^{commit}')
$prefix = Invoke-Checked git @('-C', $SourceDir, 'rev-parse', '--show-prefix')
$tree = $prefix ? "${commit}:$($prefix.TrimEnd('/'))" : $commit
$blob = "$App-$($commit.Substring(0,12))-$([guid]::NewGuid().ToString('N')).tar.gz"
$archive = Join-Path $PWD $blob
try {
    Write-VerifyLog "커밋된 앱 소스 패키징: $SourceDir ($commit)"
    Invoke-Checked git @('-C', $repo, 'archive', '--format=tar.gz', '-o', $archive, $tree, '--', '.',
        ':(glob,exclude)**/.env*', ':(glob,exclude)**/node_modules/**', ':(glob,exclude)**/dist/**',
        ':(glob,exclude)**/.vite/**', ':(glob,exclude)**/registration/**', ':(glob,exclude)**/_test.md')
    Invoke-Checked tar @('-tzf', $archive, 'Dockerfile') | Out-Null
    $config = Read-VerifyJson (Invoke-Checked tar @('-xOzf', $archive, 'app.config.json'))
    if ($config.app -isnot [string] -or $config.app -cne $App) { throw '커밋된 app.config.json의 app 값이 일치하지 않습니다.' }
    Invoke-AzCli storage blob upload --subscription $env:AZURE_SUBSCRIPTION_ID --account-name $env:STORAGE_ACCOUNT `
        --container-name upload --name $blob --file $archive --auth-mode login --content-type application/gzip `
        --overwrite false --no-progress --output none | Out-Null
    Write-VerifyLog "Blob 업로드 완료: $($env:STORAGE_ACCOUNT)/upload/$blob"
    $blob
} finally {
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
}
