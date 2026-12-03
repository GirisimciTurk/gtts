# Bir PE dosyasının (exe/dll) içe aktardığı DLL adlarını döndürür: normal ve gecikmeli içe aktarma tabloları.
# build-msi.ps1 ikililerin Visual C++ çalışma zamanına (VCRUNTIME*/MSVCP*) bağlı olmadığını bununla denetler:
# temiz Windows'ta bu DLL'ler yoktur ve servis 0xC0000135 ile açılamaz (MSI hata 1920 ile geri alınır).
#   . .\pe-imports.ps1; Get-PeImports gtts-agent.exe
function Get-PeImports([string] $Path) {
    $b = [IO.File]::ReadAllBytes((Resolve-Path $Path).Path)
    $pe = [BitConverter]::ToInt32($b, 0x3C)
    if ([BitConverter]::ToUInt32($b, $pe) -ne 0x4550) { throw "$Path bir PE dosyası değil" }
    $sections = [BitConverter]::ToUInt16($b, $pe + 6)
    $optSize = [BitConverter]::ToUInt16($b, $pe + 20)
    $opt = $pe + 24
    $dirs = $opt + $(if ([BitConverter]::ToUInt16($b, $opt) -eq 0x20B) { 112 } else { 96 })
    $secTable = $opt + $optSize
    $toOffset = {
        param([uint32] $rva)
        for ($i = 0; $i -lt $sections; $i++) {
            $s = $secTable + 40 * $i
            $va = [BitConverter]::ToUInt32($b, $s + 12)
            $size = [Math]::Max([BitConverter]::ToUInt32($b, $s + 8), [BitConverter]::ToUInt32($b, $s + 16))
            if ($rva -ge $va -and $rva -lt $va + $size) { return $rva - $va + [BitConverter]::ToUInt32($b, $s + 20) }
        }
        throw "RVA 0x$('{0:X}' -f $rva) hiçbir bölümde değil"
    }
    $readName = {
        param([uint32] $rva)
        $o = & $toOffset $rva
        $e = $o
        while ($b[$e] -ne 0) { $e++ }
        [Text.Encoding]::ASCII.GetString($b, $o, $e - $o)
    }
    # Veri dizini 1: içe aktarma (20 baytlık tanımlayıcılar, ad RVA'sı +12); 13: gecikmeli (32 bayt, ad +4).
    foreach ($d in @(@{ Index = 1; Size = 20; NameAt = 12 }, @{ Index = 13; Size = 32; NameAt = 4 })) {
        $rva = [BitConverter]::ToUInt32($b, $dirs + 8 * $d.Index)
        if ($rva -eq 0) { continue }
        $o = & $toOffset $rva
        while ($true) {
            $nameRva = [BitConverter]::ToUInt32($b, $o + $d.NameAt)
            if ($nameRva -eq 0) { break }
            & $readName $nameRva
            $o += $d.Size
        }
    }
}
