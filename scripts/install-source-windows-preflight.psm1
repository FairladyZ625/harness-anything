function Test-SourceElectronProcess {
  param(
    [Parameter(Mandatory = $true)][string]$ElectronBinary,
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$Processes
  )

  $expectedPath = [IO.Path]::GetFullPath($ElectronBinary)
  foreach ($process in $Processes) {
    if ($process.Name -eq 'electron.exe' -and $process.ExecutablePath -and
      [string]::Equals([IO.Path]::GetFullPath($process.ExecutablePath), $expectedPath, [StringComparison]::OrdinalIgnoreCase)) {
      return $true
    }
  }
  return $false
}

Export-ModuleMember -Function Test-SourceElectronProcess
