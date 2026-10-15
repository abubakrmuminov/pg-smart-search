param(
    [string]$LogFile = "bench/raw/docker_stats_bench_real.log",
    [int]$IntervalMs = 500
)

$outDir = Split-Path -Parent $LogFile
if ($outDir -and -not (Test-Path $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

$writer = [System.IO.StreamWriter]::new($LogFile, $false, [System.Text.Encoding]::UTF8)
$writer.WriteLine("=== Docker Stats Monitoring ===")
$writer.WriteLine("Started: " + (Get-Date).ToUniversalTime().ToString("o"))
$writer.Flush()

try {
    while ($true) {
        $ts = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
        $output = docker stats --no-stream --format "{{.Name}}`t{{.CPUPerc}}`t{{.MemUsage}}`t{{.NetIO}}`t{{.BlockIO}}`t{{.PIDs}}" 2>$null
        if ($output) {
            foreach ($line in $output) {
                if ($line.Trim().Length -gt 0) {
                    $writer.WriteLine("[$ts] $line")
                }
            }
            $writer.Flush()
        }
        Start-Sleep -Milliseconds $IntervalMs
    }
} finally {
    $writer.WriteLine("Stopped: " + (Get-Date).ToUniversalTime().ToString("o"))
    $writer.Close()
}
