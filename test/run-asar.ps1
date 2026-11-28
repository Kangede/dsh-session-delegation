param(
  [Parameter(Mandatory = $true)][string]$Script,
  [string[]]$ScriptArgs = @()
)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$exe = $env:DSH_NODE_EXECUTABLE
$quoted = @('"' + $Script + '"')
foreach ($a in $ScriptArgs) { $quoted += '"' + ($a -replace '"', '\"') + '"' }
$start = [System.Diagnostics.ProcessStartInfo]::new($exe)
$start.Arguments = ($quoted -join ' ')
$start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
if ($process.ExitCode -ne 0) {
  [Console]::Error.Write($stderr.Result)
  [Console]::Error.Write("`n[exit code: " + $process.ExitCode + "]`n")
}
exit $process.ExitCode
