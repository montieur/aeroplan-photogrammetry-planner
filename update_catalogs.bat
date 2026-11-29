@echo off
setlocal
cd /d "%~dp0"
echo AeroPlan - actualizar catalogos GNSS (RBMC, Geo+, GEODNET). Requer internet.
python scripts\build_rbmc_ntrip.py || goto :err
python scripts\build_geoplus_catalog.py || goto :err
python scripts\build_geodnet_catalog.py || goto :err
echo Catalogos actualizados. Reinicie a aplicacao (Ctrl+F5 no browser).
goto :end
:err
echo Falha ao actualizar - os catalogos anteriores foram mantidos.
pause
:end
endlocal
