/**
 * Artisti di riferimento per ogni genere del quiz. File identico in bot_ds e bot_slack.
 * Servono perche' la search "genre:" di Spotify mescola nomi famosi e omonimi a caso
 * (rock: Genki Rockets, Gene Rockwell; reggae: il cast di EPIC) e con le credenziali
 * client gli artisti non hanno piu' i campi genres e popularity per filtrarli.
 * Le chiavi sono i generi di trackPool.GENRES.
 */
const GENRE_SEEDS = {
    'pop': [
        'Taylor Swift', 'Dua Lipa', 'Ed Sheeran', 'Ariana Grande', 'Bruno Mars', 'Katy Perry',
        'Lady Gaga', 'The Weeknd', 'Harry Styles', 'Billie Eilish', 'Justin Bieber', 'Rihanna',
    ],
    'rock': [
        'Queen', 'The Rolling Stones', 'AC/DC', 'Led Zeppelin', 'Nirvana', 'Foo Fighters',
        'Red Hot Chili Peppers', 'Guns N\' Roses', 'Bon Jovi', 'The Beatles', 'Pink Floyd', 'Aerosmith',
    ],
    'indie rock': [
        'Arctic Monkeys', 'The Strokes', 'The Killers', 'Franz Ferdinand', 'Vampire Weekend',
        'Arcade Fire', 'Two Door Cinema Club', 'The White Stripes', 'Kings of Leon', 'Yeah Yeah Yeahs',
        'Modest Mouse', 'The Kooks',
    ],
    'metal': [
        'Metallica', 'Iron Maiden', 'Black Sabbath', 'Slipknot', 'System Of A Down', 'Megadeth',
        'Judas Priest', 'Pantera', 'Rammstein', 'Avenged Sevenfold', 'Slayer', 'Korn',
    ],
    'punk': [
        'Ramones', 'The Clash', 'Sex Pistols', 'Green Day', 'The Offspring', 'blink-182',
        'Bad Religion', 'Sum 41', 'Rancid', 'Dead Kennedys', 'NOFX', 'Misfits',
    ],
    'r&b': [
        'Beyoncé', 'Usher', 'Alicia Keys', 'SZA', 'Frank Ocean', 'Mariah Carey',
        'Destiny\'s Child', 'Boyz II Men', 'Ne-Yo', 'TLC', 'Daniel Caesar', 'H.E.R.',
    ],
    'jazz': [
        'Louis Armstrong', 'Ella Fitzgerald', 'Frank Sinatra', 'Miles Davis', 'Nina Simone', 'Billie Holiday',
        'Dave Brubeck', 'John Coltrane', 'Chet Baker', 'Nat King Cole', 'Duke Ellington', 'Norah Jones',
    ],
    'blues': [
        'B.B. King', 'Muddy Waters', 'John Lee Hooker', 'Stevie Ray Vaughan', 'Etta James', 'Howlin\' Wolf',
        'Gary Moore', 'Eric Clapton', 'Joe Bonamassa', 'Buddy Guy', 'Albert King', 'Ray Charles',
    ],
    'reggae': [
        'Bob Marley & The Wailers', 'Peter Tosh', 'Jimmy Cliff', 'UB40', 'Toots & The Maytals', 'Sean Paul',
        'Shaggy', 'Damian Marley', 'Steel Pulse', 'Burning Spear', 'Inner Circle', 'Ziggy Marley',
    ],
    'latin': [
        'Shakira', 'Bad Bunny', 'J Balvin', 'Daddy Yankee', 'Ricky Martin', 'Enrique Iglesias',
        'Luis Fonsi', 'Karol G', 'Maluma', 'Rosalía', 'Marc Anthony', 'Juanes',
    ],
};

module.exports = { GENRE_SEEDS };
